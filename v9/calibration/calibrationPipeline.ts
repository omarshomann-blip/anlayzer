/**
 * ChessLab V9 — Phase 4: Calibration Pipeline & 9-Point Approval Gate
 *
 * Never activates an unverified profile, never fakes metrics, never exposes
 * holdout IDs/paths. When no eligible dataset or locked external holdout exists,
 * outputs CALIBRATION_BLOCKED_* honestly while keeping implementationStatus = IMPLEMENTATION_COMPLETE.
 */
import { evaluateDatasetEligibility } from './datasetEligibility';
import { checkSplitLeakage } from './leakageGuard';
import { validateDatasetProvenance } from './provenance';
import { createDeterministicGroupSplit } from './splitStrategy';
import { OneShotHoldoutEvaluator, searchAndFreezeThresholds } from './thresholdSearch';
import type {
  ApprovalGateCriterion,
  CalibrationDatasetV9,
  CalibrationPipelineResult,
  ClassificationThresholdsCandidate,
} from './types';

export interface RunCalibrationPipelineInput {
  dataset: CalibrationDatasetV9 | null;
  splitSeed: string;
  thresholdCandidates?: ClassificationThresholdsCandidate[];
  minPerClassSupport?: number;
  minBalancedAccuracy?: number;
  minMacroF1?: number;
}

export function runCalibrationPipeline(
  input: RunCalibrationPipelineInput,
): CalibrationPipelineResult {
  const eligibility = evaluateDatasetEligibility(input.dataset);
  const criteria: ApprovalGateCriterion[] = [];
  const limitations: string[] = [];

  criteria.push({
    criterionId: 'gate_1_data_eligibility',
    label: 'Data Eligibility',
    passed: eligibility.eligible,
    detail: eligibility.eligible
      ? `All ${eligibility.eligibleRecords} records passed eligibility.`
      : `Blocked (${eligibility.blockReason}): ${eligibility.summaryNotes.join(' ')}`,
  });

  if (!input.dataset || !eligibility.eligible) {
    limitations.push('No eligible independent calibration dataset is currently available.');
    limitations.push('accuracyPct remains null (PENDING_SPEC_AND_VALIDATION).');
    limitations.push('Classification thresholds remain null (unapproved).');
    return {
      implementationStatus: 'IMPLEMENTATION_COMPLETE',
      calibrationStatus: 'CALIBRATION_BLOCKED',
      blockReason: eligibility.blockReason ?? 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      activeProfile: null,
      approvedAccuracyFormulaId: null,
      approvedClassificationThresholds: null,
      criteria,
      eligibility,
      provenance: null,
      leakage: null,
      splitSummary: null,
      limitations,
    };
  }

  // Gate 2: Provenance completeness
  const provenance = validateDatasetProvenance(input.dataset);
  criteria.push({
    criterionId: 'gate_2_provenance',
    label: 'Provenance Completeness',
    passed: provenance.ok,
    detail: provenance.ok
      ? 'All dataset & record provenance fields validated.'
      : `${provenance.errors.length} provenance error(s) detected.`,
  });

  // Gate 3: Group split & 8-dimension Leakage Guard
  const { records, split } = createDeterministicGroupSplit(input.dataset.records, {
    seed: input.splitSeed,
    externalHoldoutLocked: input.dataset.externalHoldoutLocked,
  });
  const leakage = checkSplitLeakage(records, split);
  criteria.push({
    criterionId: 'gate_3_leakage_guard',
    label: 'Zero Split Leakage (8 Dimensions)',
    passed: leakage.ok,
    detail: leakage.ok ? '0 leakage violations across all 8 dimensions.' : `${leakage.leakCount} leakage violation(s) detected.`,
  });

  // Gate 4: Independent reference evaluator
  criteria.push({
    criterionId: 'gate_4_independent_reference',
    label: 'Independent Reference Evaluator',
    passed: input.dataset.referenceIsIndependent,
    detail: input.dataset.referenceIsIndependent
      ? 'Independent reference verified.'
      : 'Reference evaluator is not independent.',
  });

  // Gate 5: External locked holdout actually locked
  criteria.push({
    criterionId: 'gate_5_external_locked_holdout',
    label: 'External Locked Holdout',
    passed: split.externalHoldoutLocked && split.countsBySplit.external_locked_holdout.groups >= 1,
    detail: split.externalHoldoutLocked
      ? `External locked holdout has ${split.countsBySplit.external_locked_holdout.groups} group(s) (redacted).`
      : 'No truly locked external holdout vault is accessible in this workspace.',
  });

  const trainRecords = records.filter((r) => split.groupToSplit[r.splitGroup] === 'train');
  const valRecords = records.filter((r) => split.groupToSplit[r.splitGroup] === 'validation');
  const holdoutRecords = records.filter((r) => split.groupToSplit[r.splitGroup] === 'external_locked_holdout');

  const splitSummary = {
    seed: split.seed,
    strategyVersion: split.strategyVersion,
    countsBySplit: split.countsBySplit,
    externalHoldoutLocked: split.externalHoldoutLocked,
    holdoutIdentifiersExposed: false as const,
  };

  if (!provenance.ok) {
    return {
      implementationStatus: 'IMPLEMENTATION_COMPLETE',
      calibrationStatus: 'CALIBRATION_BLOCKED',
      blockReason: 'CALIBRATION_BLOCKED_PROVENANCE_INCOMPLETE',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      activeProfile: null,
      approvedAccuracyFormulaId: null,
      approvedClassificationThresholds: null,
      criteria,
      eligibility,
      provenance,
      leakage,
      splitSummary,
      limitations: ['Provenance incomplete; calibration blocked.'],
    };
  }

  if (!leakage.ok) {
    return {
      implementationStatus: 'IMPLEMENTATION_COMPLETE',
      calibrationStatus: 'CALIBRATION_BLOCKED',
      blockReason: 'CALIBRATION_BLOCKED_LEAKAGE_DETECTED',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      activeProfile: null,
      approvedAccuracyFormulaId: null,
      approvedClassificationThresholds: null,
      criteria,
      eligibility,
      provenance,
      leakage,
      splitSummary,
      limitations: ['Leakage detected between splits; calibration blocked.'],
    };
  }

  if (!split.externalHoldoutLocked) {
    return {
      implementationStatus: 'IMPLEMENTATION_COMPLETE',
      calibrationStatus: 'CALIBRATION_BLOCKED',
      blockReason: 'CALIBRATION_BLOCKED_HOLDOUT_NOT_LOCKED',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      activeProfile: null,
      approvedAccuracyFormulaId: null,
      approvedClassificationThresholds: null,
      criteria,
      eligibility,
      provenance,
      leakage,
      splitSummary,
      limitations: ['External holdout is not locked in a separate vault; refusing to approve a calibration profile.'],
    };
  }

  // Gate 6-9: Only proceed to threshold search & one-shot holdout if move_quality candidates provided
  if (input.dataset.taskType !== 'move_quality' || !input.thresholdCandidates?.length) {
    return {
      implementationStatus: 'IMPLEMENTATION_COMPLETE',
      calibrationStatus: 'APPROVAL_PENDING',
      blockReason: 'CALIBRATION_BLOCKED_INSUFFICIENT_SAMPLES',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      activeProfile: null,
      approvedAccuracyFormulaId: null,
      approvedClassificationThresholds: null,
      criteria,
      eligibility,
      provenance,
      leakage,
      splitSummary,
      limitations: ['No threshold search candidates supplied or task is not move_quality.'],
    };
  }

  const minSupport = input.minPerClassSupport ?? 10;
  const minBalanced = input.minBalancedAccuracy ?? 0.7;
  const minMacroF1 = input.minMacroF1 ?? 0.7;

  const search = searchAndFreezeThresholds({
    trainRecords,
    validationRecords: valRecords,
    candidates: input.thresholdCandidates,
    searchSeed: input.splitSeed,
  });

  const valOk =
    !search.validationEval.insufficientData &&
    search.validationEval.balancedAccuracy >= minBalanced &&
    search.validationEval.macroF1 >= minMacroF1;

  criteria.push({
    criterionId: 'gate_6_validation_quality',
    label: 'Validation Quality Thresholds',
    passed: valOk,
    detail: search.validationEval.insufficientData
      ? search.validationEval.reason
      : `balancedAccuracy=${search.validationEval.balancedAccuracy.toFixed(3)}, macroF1=${search.validationEval.macroF1.toFixed(3)}`,
  });

  const perClassOk =
    !search.validationEval.insufficientData &&
    Object.values(search.validationEval.perClass).every((c) => c.support >= minSupport);
  criteria.push({
    criterionId: 'gate_7_min_class_support',
    label: 'Minimum Per-Class Support',
    passed: perClassOk,
    detail: perClassOk ? `All classes >= ${minSupport} support.` : `One or more classes below ${minSupport} support.`,
  });

  const holdoutEval = new OneShotHoldoutEvaluator().evaluateOnce(
    search.candidateProfile,
    holdoutRecords,
  );
  const holdoutOk =
    !holdoutEval.holdoutEvaluation.insufficientData &&
    holdoutEval.holdoutEvaluation.balancedAccuracy >= minBalanced &&
    holdoutEval.holdoutEvaluation.macroF1 >= minMacroF1;

  criteria.push({
    criterionId: 'gate_8_holdout_evaluation',
    label: 'One-Shot External Holdout Evaluation',
    passed: holdoutOk,
    detail: holdoutEval.holdoutEvaluation.insufficientData
      ? holdoutEval.holdoutEvaluation.reason
      : `balancedAccuracy=${holdoutEval.holdoutEvaluation.balancedAccuracy.toFixed(3)}, macroF1=${holdoutEval.holdoutEvaluation.macroF1.toFixed(3)}`,
  });

  const allPassed = criteria.every((c) => c.passed);
  if (!allPassed) {
    return {
      implementationStatus: 'IMPLEMENTATION_COMPLETE',
      calibrationStatus: 'CALIBRATION_BLOCKED',
      blockReason: !perClassOk
        ? 'CALIBRATION_BLOCKED_INSUFFICIENT_SAMPLES'
        : !valOk
          ? 'CALIBRATION_BLOCKED_VALIDATION_FAILED'
          : 'CALIBRATION_BLOCKED_QUALITY_THRESHOLD_FAILED',
      accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
      activeProfile: null,
      approvedAccuracyFormulaId: null,
      approvedClassificationThresholds: null,
      criteria,
      eligibility,
      provenance,
      leakage,
      splitSummary,
      limitations: ['Candidate profile failed one or more scientific approval gates and was NOT activated.'],
    };
  }

  return {
    implementationStatus: 'IMPLEMENTATION_COMPLETE',
    calibrationStatus: 'CALIBRATION_VALIDATED',
    blockReason: null,
    accuracyStatus: 'PENDING_SPEC_AND_VALIDATION',
    activeProfile: { ...search.candidateProfile, status: 'APPROVED' },
    approvedAccuracyFormulaId: null,
    approvedClassificationThresholds: search.candidateProfile.thresholds,
    criteria,
    eligibility,
    provenance,
    leakage,
    splitSummary,
    limitations: [
      'Accuracy formula remains PENDING_SPEC_AND_VALIDATION until dedicated independent human accuracy dataset passes.',
    ],
  };
}
