/**
 * ChessLab V9 — Phase 4: Data Eligibility Gate
 *
 * Strictly rejects legacy corpus records (deterministic_repo_seed, unlabelled,
 * non-Stockfish-evaluated), restricted evaluation sets (holdout/anchor/canary/core8),
 * synthetic/mock/fixture labels, and non-independent references.
 * NEVER reveals restricted identifiers or file paths in outputs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { isRestrictedIdentifier } from './provenance';
import type { CalibrationDatasetV9, EligibilityAuditResult } from './types';

const DISALLOWED_EVAL_SOURCES = new Set([
  'deterministic_repo_seed',
  'synthetic',
  'mock',
  'fixture',
  'auto_generated',
  'heuristic_stub',
  'unknown',
]);

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

export function evaluateDatasetEligibility(
  dataset: CalibrationDatasetV9 | null,
): EligibilityAuditResult {
  if (!dataset || dataset.records.length === 0) {
    return {
      eligible: false,
      blockReason: 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET',
      totalRecords: 0,
      eligibleRecords: 0,
      rejectedCountsByReason: { empty_or_missing_dataset: 1 },
      restrictedSourceMatchCount: 0,
      summaryNotes: ['No calibration dataset supplied or dataset contains zero records.'],
    };
  }

  const rejected: Record<string, number> = {};
  let restrictedMatches = 0;
  let eligibleCount = 0;

  if (isRestrictedIdentifier(dataset.source)) {
    restrictedMatches += dataset.records.length;
    bump(rejected, 'restricted_dataset_source');
  }
  if (!dataset.license || ['unknown', 'unspecified', 'none'].includes(dataset.license.trim().toLowerCase())) {
    bump(rejected, 'missing_or_unverified_license');
  }
  if (DISALLOWED_EVAL_SOURCES.has(dataset.collectionMethod.trim().toLowerCase())) {
    bump(rejected, 'disallowed_collection_method');
  }
  if (!dataset.referenceIsIndependent) {
    bump(rejected, 'reference_not_independent');
  }

  for (const r of dataset.records) {
    const reasons: string[] = [];
    if (isRestrictedIdentifier(r.sourceGameRef) || isRestrictedIdentifier(r.gameLineage) || isRestrictedIdentifier(r.recordId)) {
      restrictedMatches += 1;
      reasons.push('restricted_eval_source');
    }
    const provLower = r.labelProvenance.trim().toLowerCase();
    if (
      DISALLOWED_EVAL_SOURCES.has(provLower) ||
      provLower.includes('synthetic') ||
      provLower.includes('deterministic_repo_seed')
    ) {
      reasons.push('synthetic_or_legacy_label_provenance');
    }
    if (r.taskType === 'wdl_outcome') {
      if (r.labels.wdlOutcome === null || r.labels.wdlOutcome === undefined) reasons.push('missing_wdl_outcome_label');
    } else if (r.taskType === 'move_quality') {
      if (!r.labels.moveQualityClass) reasons.push('missing_move_quality_label');
    } else if (r.taskType === 'move_accuracy') {
      if (r.labels.humanAccuracyPct === null || r.labels.humanAccuracyPct === undefined) reasons.push('missing_human_accuracy_label');
    }
    if (r.taskType !== dataset.taskType) {
      reasons.push('mixed_task_type');
    }
    if (!r.stockfishEvaluated && dataset.taskType !== 'wdl_outcome') {
      reasons.push('not_stockfish_evaluated');
    }

    if (reasons.length === 0) {
      eligibleCount += 1;
    } else {
      for (const reason of reasons) bump(rejected, reason);
    }
  }

  const datasetLevelBlock =
    isRestrictedIdentifier(dataset.source) ||
    !dataset.license ||
    ['unknown', 'unspecified', 'none'].includes(dataset.license.trim().toLowerCase()) ||
    DISALLOWED_EVAL_SOURCES.has(dataset.collectionMethod.trim().toLowerCase());

  if (datasetLevelBlock || eligibleCount === 0) {
    return {
      eligible: false,
      blockReason: !dataset.referenceIsIndependent
        ? 'CALIBRATION_BLOCKED_NO_INDEPENDENT_REFERENCE'
        : 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET',
      totalRecords: dataset.records.length,
      eligibleRecords: datasetLevelBlock ? 0 : eligibleCount,
      rejectedCountsByReason: rejected,
      restrictedSourceMatchCount: restrictedMatches,
      summaryNotes: [
        `Eligible records: ${datasetLevelBlock ? 0 : eligibleCount}/${dataset.records.length}.`,
        restrictedMatches > 0 ? `Restricted source records detected and redacted: ${restrictedMatches}.` : 'No restricted source records detected.',
      ],
    };
  }

  if (!dataset.referenceIsIndependent) {
    return {
      eligible: false,
      blockReason: 'CALIBRATION_BLOCKED_NO_INDEPENDENT_REFERENCE',
      totalRecords: dataset.records.length,
      eligibleRecords: eligibleCount,
      rejectedCountsByReason: rejected,
      restrictedSourceMatchCount: restrictedMatches,
      summaryNotes: ['Dataset lacks an independent reference evaluator.'],
    };
  }

  if (eligibleCount < dataset.records.length) {
    return {
      eligible: false,
      blockReason: 'CALIBRATION_BLOCKED_PROVENANCE_INCOMPLETE',
      totalRecords: dataset.records.length,
      eligibleRecords: eligibleCount,
      rejectedCountsByReason: rejected,
      restrictedSourceMatchCount: restrictedMatches,
      summaryNotes: [
        `Dataset contains ${dataset.records.length - eligibleCount} ineligible records; clean/filter before calibration.`,
      ],
    };
  }

  return {
    eligible: true,
    blockReason: null,
    totalRecords: dataset.records.length,
    eligibleRecords: eligibleCount,
    rejectedCountsByReason: {},
    restrictedSourceMatchCount: 0,
    summaryNotes: [`All ${eligibleCount} records passed eligibility checks.`],
  };
}

/**
 * Read-only aggregate audit of legacy JSONL corpus (e.g. lab/tuner/corpus.jsonl).
 * NEVER returns or prints restricted record IDs, game IDs, or paths.
 */
export function auditLegacyCorpusFileReadOnly(filePath: string): EligibilityAuditResult {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return {
      eligible: false,
      blockReason: 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET',
      totalRecords: 0,
      eligibleRecords: 0,
      rejectedCountsByReason: { file_not_found: 1 },
      restrictedSourceMatchCount: 0,
      summaryNotes: ['Legacy corpus file does not exist in workspace.'],
    };
  }

  const lines = fs
    .readFileSync(resolved, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const rejected: Record<string, number> = {};
  let restrictedCount = 0;
  let eligibleCount = 0;

  for (const line of lines) {
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      bump(rejected, 'invalid_json_line');
      continue;
    }

    const rowReasons: string[] = [];
    const src = String(row.source ?? '');
    const gid = String(row.gameId ?? '');
    const evalSrc = String(row.evalSource ?? '').trim().toLowerCase();

    if (isRestrictedIdentifier(src) || isRestrictedIdentifier(gid)) {
      restrictedCount += 1;
      rowReasons.push('restricted_eval_source');
    }
    if (DISALLOWED_EVAL_SOURCES.has(evalSrc)) {
      rowReasons.push(`disallowed_eval_source:${evalSrc}`);
    }
    if (row.stockfishEvaluated !== true) {
      rowReasons.push('not_stockfish_evaluated');
    }
    const hasLabel =
      row.label !== null && row.label !== undefined && String(row.label).trim().length > 0;
    if (!hasLabel) {
      rowReasons.push('missing_reference_label');
    }

    if (rowReasons.length === 0) {
      eligibleCount += 1;
    } else {
      for (const reason of rowReasons) bump(rejected, reason);
    }
  }

  return {
    eligible: eligibleCount > 0 && eligibleCount === lines.length,
    blockReason: eligibleCount === 0 ? 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET' : null,
    totalRecords: lines.length,
    eligibleRecords: eligibleCount,
    rejectedCountsByReason: rejected,
    restrictedSourceMatchCount: restrictedCount,
    summaryNotes: [
      `Read-only aggregate audit of legacy corpus: total=${lines.length}, eligible=${eligibleCount}, restricted_redacted=${restrictedCount}.`,
      'Zero holdout identifiers or paths were exposed.',
    ],
  };
}
