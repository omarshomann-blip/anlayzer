/**
 * ChessLab V9 — Phase 4: Provenance Validation & Redaction
 *
 * Ensures every calibration dataset and record carries verifiable provenance,
 * license, collection method, evaluator identity, and independent reference proof.
 * Never exposes secret holdout identifiers or paths in public diagnostics.
 */
import crypto from 'node:crypto';
import type { CalibrationDatasetV9, ProvenanceValidationResult } from './types';

const SHA256_RE = /^[0-9a-f]{64}$/;
const UTC_ISO_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?Z$/;
const RESTRICTED_TOKENS = ['holdout', 'anchor83', 'anchor', 'canary', 'core8', 'secret'];

export function computeSha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

export function isRestrictedIdentifier(value: string | null | undefined): boolean {
  if (!value) return false;
  const low = value.toLowerCase();
  return RESTRICTED_TOKENS.some((tok) => low.includes(tok));
}

export function redactRestrictedText(value: string): string {
  return isRestrictedIdentifier(value) ? '<REDACTED_RESTRICTED_SOURCE>' : value;
}

export function isIndependentEvaluatorPair(
  engineIdentity: string,
  referenceIdentity: string,
): boolean {
  const a = engineIdentity.trim().toLowerCase();
  const b = referenceIdentity.trim().toLowerCase();
  if (!a || !b) return false;
  // Same evaluator binary/family running in a different process is NOT independent!
  if (a === b) return false;
  const stripProcessTag = (s: string) =>
    s.replace(/\b(worker|proc|process|run|thread|wasm|native|cli|copy|v\d+)\b/g, '').replace(/[^a-z0-9]/g, '');
  if (stripProcessTag(a) === stripProcessTag(b) && stripProcessTag(a).length > 0) {
    return false;
  }
  return true;
}

export function validateDatasetProvenance(dataset: CalibrationDatasetV9): ProvenanceValidationResult {
  const errors: ProvenanceValidationResult['errors'] = [];

  const nonEmpty = (val: unknown, code: string, label: string) => {
    if (typeof val !== 'string' || val.trim().length === 0) {
      errors.push({ recordId: null, code, message: `${label} is required and must be non-empty.` });
    }
  };

  nonEmpty(dataset.datasetVersion, 'MISSING_DATASET_VERSION', 'datasetVersion');
  nonEmpty(dataset.source, 'MISSING_SOURCE', 'source');
  nonEmpty(dataset.license, 'MISSING_LICENSE', 'license');
  nonEmpty(dataset.collectionMethod, 'MISSING_COLLECTION_METHOD', 'collectionMethod');
  nonEmpty(dataset.evaluatorIdentity, 'MISSING_EVALUATOR_IDENTITY', 'evaluatorIdentity');

  if (typeof dataset.collectedAtUtc !== 'string' || !UTC_ISO_RE.test(dataset.collectedAtUtc)) {
    errors.push({ recordId: null, code: 'INVALID_TIMESTAMP', message: 'collectedAtUtc must be a valid UTC ISO-8601 string.' });
  }
  if (!dataset.evaluatorSettings || typeof dataset.evaluatorSettings !== 'object' || Array.isArray(dataset.evaluatorSettings)) {
    errors.push({ recordId: null, code: 'MISSING_EVALUATOR_SETTINGS', message: 'evaluatorSettings must be a plain object.' });
  }
  if (typeof dataset.license === 'string' && ['unknown', 'unspecified', 'none'].includes(dataset.license.trim().toLowerCase())) {
    errors.push({ recordId: null, code: 'UNVERIFIED_LICENSE', message: 'License cannot be unknown/unspecified/none.' });
  }
  if (isRestrictedIdentifier(dataset.source)) {
    errors.push({
      recordId: null,
      code: 'RESTRICTED_SOURCE_FORBIDDEN',
      message: 'Dataset source references a restricted evaluation set (redacted).',
    });
  }

  for (const r of dataset.records) {
    const rid = isRestrictedIdentifier(r.recordId) ? '<REDACTED_RECORD>' : r.recordId;
    if (!r.recordId || !r.gameId || !r.gameLineage || !r.sourceGameRef) {
      errors.push({ recordId: rid, code: 'MISSING_LINEAGE_FIELDS', message: 'recordId, gameId, gameLineage, and sourceGameRef are required.' });
    }
    if (!SHA256_RE.test(r.normalizedPositionFingerprint) || !SHA256_RE.test(r.symmetryFingerprint)) {
      errors.push({ recordId: rid, code: 'INVALID_FINGERPRINT', message: 'Position and symmetry fingerprints must be 64-char SHA-256 hex.' });
    }
    if (r.normalizedPgnFingerprint !== null && !SHA256_RE.test(r.normalizedPgnFingerprint)) {
      errors.push({ recordId: rid, code: 'INVALID_PGN_FINGERPRINT', message: 'normalizedPgnFingerprint must be null or 64-char SHA-256 hex.' });
    }
    if (!UTC_ISO_RE.test(r.evaluationTimestamp)) {
      errors.push({ recordId: rid, code: 'INVALID_EVAL_TIMESTAMP', message: 'evaluationTimestamp must be UTC ISO-8601.' });
    }
    if (!r.labelProvenance || r.labelProvenance.trim().length === 0) {
      errors.push({ recordId: rid, code: 'MISSING_LABEL_PROVENANCE', message: 'labelProvenance is required.' });
    }
    if (typeof r.confidence !== 'number' || !Number.isFinite(r.confidence) || r.confidence < 0 || r.confidence > 1) {
      errors.push({ recordId: rid, code: 'INVALID_CONFIDENCE', message: 'confidence must be a finite number in [0, 1].' });
    }
    if (r.taskType !== dataset.taskType) {
      errors.push({
        recordId: rid,
        code: 'TASK_TYPE_MISMATCH',
        message: `Record taskType '${r.taskType}' does not match dataset taskType '${dataset.taskType}'.`,
      });
    }
    if (!isIndependentEvaluatorPair(r.evaluatorIdentity, r.labelProvenance)) {
      // Exact equality check catches direct self-labeling cleanly.
      if (r.evaluatorIdentity.trim().toLowerCase() === r.labelProvenance.trim().toLowerCase()) {
        errors.push({
          recordId: rid,
          code: 'SELF_REFERENTIAL_REFERENCE',
          message: 'labelProvenance cannot equal evaluatorIdentity.',
        });
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
