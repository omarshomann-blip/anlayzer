/**
 * ChessLab V9 — Phase 4: Calibration Report Formatter
 * Clearly distinguishes IMPLEMENTATION_COMPLETE from CALIBRATION_VALIDATED /
 * CALIBRATION_BLOCKED / APPROVAL_PENDING without leaking holdout IDs or paths.
 */
import type { CalibrationPipelineResult } from './types';

export function formatCalibrationSummaryMarkdown(result: CalibrationPipelineResult): string {
  const lines: string[] = [
    '# ChessLab V9 — Calibration Pipeline Status Summary',
    '',
    `- **Implementation Status:** \`${result.implementationStatus}\``,
    `- **Calibration Status:** \`${result.calibrationStatus}\``,
    `- **Block Reason:** \`${result.blockReason ?? 'NONE'}\``,
    `- **Accuracy Status:** \`${result.accuracyStatus}\``,
    `- **Active Calibration Profile:** \`${result.activeProfile ? result.activeProfile.profileSha256 : 'null (NONE)'}\``,
    `- **Approved Classification Thresholds:** \`${result.approvedClassificationThresholds ? result.approvedClassificationThresholds.candidateId : 'null (UNAPPROVED)'}\``,
    '',
    '## Approval Gate Criteria',
    '',
    '| Criterion | Status | Detail |',
    '|---|---|---|',
  ];

  for (const c of result.criteria) {
    lines.push(`| ${c.label} | ${c.passed ? 'PASS' : 'BLOCKED'} | ${c.detail} |`);
  }

  lines.push('', '## Data Eligibility Audit', '');
  lines.push(`- Total Records: \`${result.eligibility.totalRecords}\``);
  lines.push(`- Eligible Records: \`${result.eligibility.eligibleRecords}\``);
  lines.push(`- Restricted Source Matches (Redacted): \`${result.eligibility.restrictedSourceMatchCount}\``);

  if (result.splitSummary) {
    lines.push('', '## Split Summary (Holdout Identifiers Redacted)', '');
    lines.push(`- Strategy: \`${result.splitSummary.strategyVersion}\` (seed: \`${result.splitSummary.seed}\`)`);
    lines.push(`- External Holdout Locked: \`${result.splitSummary.externalHoldoutLocked}\``);
    lines.push(`- Holdout Identifiers Exposed: \`${result.splitSummary.holdoutIdentifiersExposed}\``);
    lines.push(`- Train: ${result.splitSummary.countsBySplit.train.groups} groups / ${result.splitSummary.countsBySplit.train.records} records`);
    lines.push(`- Validation: ${result.splitSummary.countsBySplit.validation.groups} groups / ${result.splitSummary.countsBySplit.validation.records} records`);
    lines.push(`- Holdout: ${result.splitSummary.countsBySplit.external_locked_holdout.groups} groups / ${result.splitSummary.countsBySplit.external_locked_holdout.records} records`);
  }

  if (result.limitations.length > 0) {
    lines.push('', '## Limitations', '');
    for (const lim of result.limitations) {
      lines.push(`- ${lim}`);
    }
  }

  return lines.join('\n') + '\n';
}
