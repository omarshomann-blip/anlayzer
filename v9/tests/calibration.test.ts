import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  OneShotHoldoutEvaluator,
  auditAccuracyFormulaCandidate,
  auditClassificationThresholds,
  auditLegacyCorpusFileReadOnly,
  buildAtomicSplitGroups,
  checkSplitLeakage,
  computeNormalizedPgnFingerprint,
  computePearsonCorrelation,
  computePositionFingerprints,
  computeSpearmanRankCorrelation,
  createDeterministicGroupSplit,
  evaluateClassification,
  evaluateDatasetEligibility,
  evaluateExpectedScoreCalibration,
  evaluateWdlCalibration,
  flipFenColorsAndRanks,
  formatCalibrationSummaryMarkdown,
  groupClusterBootstrapCI,
  isIndependentEvaluatorPair,
  mirrorFenFilesHorizontal,
  normalizeFenCanonical,
  normalizePgnForFingerprint,
  redactRestrictedText,
  runCalibrationPipeline,
  searchAndFreezeThresholds,
  validateDatasetProvenance,
  type CalibrationDatasetV9,
  type CalibrationRecordV9,
} from '../calibration/index';

/**
 * NOTE: Synthetic fixture records below exist ONLY to unit-test code paths
 * (schema, lineage, leakage guard, metrics, one-shot holdout lock). They are
 * NEVER used as real training/calibration data or to activate a production profile.
 */
function makeSyntheticTestRecord(overrides: Partial<CalibrationRecordV9> & { recordId: string; gameId: string; fen: string }): CalibrationRecordV9 {
  const fp = computePositionFingerprints(overrides.fen);
  return {
    recordId: overrides.recordId,
    gameId: overrides.gameId,
    gameLineage: overrides.gameLineage ?? `lin_${overrides.gameId}`,
    sourceGameRef: overrides.sourceGameRef ?? `src_${overrides.gameId}`,
    fen: overrides.fen,
    normalizedPositionFingerprint: fp.normalizedPositionFingerprint,
    symmetryFingerprint: fp.symmetryFingerprint,
    normalizedPgnFingerprint: overrides.normalizedPgnFingerprint ?? computeNormalizedPgnFingerprint(`1. e4 e5 2. Nf3 Nc6`),
    evaluatorIdentity: overrides.evaluatorIdentity ?? 'Stockfish-19-native-test',
    evaluatorSettings: overrides.evaluatorSettings ?? { depth: 12 },
    evaluationTimestamp: overrides.evaluationTimestamp ?? '2026-12-31T12:00:00Z',
    taskType: overrides.taskType ?? 'move_quality',
    labels: overrides.labels ?? { moveQualityClass: 'good' },
    labelProvenance: overrides.labelProvenance ?? 'independent_human_panel_test_fixture',
    confidence: overrides.confidence ?? 0.9,
    splitGroup: overrides.splitGroup ?? `grp_${overrides.gameId}`,
    stockfishEvaluated: overrides.stockfishEvaluated ?? true,
    sideToMove: overrides.sideToMove ?? 'w',
    expectedScoreLossPct: overrides.expectedScoreLossPct ?? 1.5,
    cpLoss: overrides.cpLoss ?? 15,
  };
}

describe('ChessLab V9 Phase 4 — Data Eligibility & Provenance', () => {
  it('audits real workspace lab/tuner/corpus.jsonl read-only and blocks it honestly without leaking holdout IDs', () => {
    const audit = auditLegacyCorpusFileReadOnly(path.resolve('lab/tuner/corpus.jsonl'));
    assert.equal(audit.eligible, false);
    assert.equal(audit.totalRecords, 204);
    assert.equal(audit.eligibleRecords, 0);
    assert.equal(audit.restrictedSourceMatchCount, 139);
    assert.equal(audit.blockReason, 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET');
    const serialized = JSON.stringify(audit).toLowerCase();
    // Ensure no specific holdout file paths/names leaked.
    assert.equal(serialized.includes('lab/data/holdout'), false);
    assert.equal(serialized.includes('anchor83/'), false);
  });

  it('rejects self-referential Stockfish-vs-Stockfish evaluators and redacts restricted tokens', () => {
    assert.equal(isIndependentEvaluatorPair('Stockfish 19 native', 'Stockfish 19 wasm'), false);
    assert.equal(isIndependentEvaluatorPair('Stockfish 19', 'Stockfish 19'), false);
    assert.equal(isIndependentEvaluatorPair('Stockfish 19', 'human_titled_panel_v1'), true);
    assert.equal(redactRestrictedText('my_holdout_game_42'), '<REDACTED_RESTRICTED_SOURCE>');
    assert.equal(redactRestrictedText('open_cc0_game_1'), 'open_cc0_game_1');
  });

  it('rejects synthetic/unlicensed datasets and validates complete provenance', () => {
    const rec = makeSyntheticTestRecord({
      recordId: 'r1',
      gameId: 'g1',
      fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1',
      labelProvenance: 'deterministic_repo_seed',
    });
    const badDs: CalibrationDatasetV9 = {
      datasetVersion: '0.0.1-test',
      taskType: 'move_quality',
      source: 'unit_test_suite',
      license: 'unknown',
      collectionMethod: 'synthetic',
      collectedAtUtc: '2026-12-31T12:00:00Z',
      evaluatorIdentity: 'Stockfish 19',
      evaluatorSettings: {},
      referenceIsIndependent: false,
      externalHoldoutLocked: false,
      records: [rec],
    };
    const elig = evaluateDatasetEligibility(badDs);
    assert.equal(elig.eligible, false);
    assert.equal(elig.eligibleRecords, 0);
    const prov = validateDatasetProvenance(badDs);
    assert.equal(prov.ok, false);
    assert.ok(prov.errors.some((e) => e.code === 'UNVERIFIED_LICENSE'));
  });
});

describe('ChessLab V9 Phase 4 — Canonical Fingerprints, Symmetry & Leakage Guard', () => {
  it('normalizes transpositions, color/rank flip symmetry, safe horizontal mirror, and PGN duplicates', () => {
    // Move clocks stripped -> identical canonical FEN
    const f1 = normalizeFenCanonical('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1');
    const f2 = normalizeFenCanonical('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 4 9');
    assert.equal(f1, f2);

    // Color/rank flip symmetry (White queen on e2 vs Black queen on e7; canonical 4-field FEN)
    const orig = '4k3/8/8/8/8/8/4Q3/4K3 w - - 0 1';
    const flipped = flipFenColorsAndRanks(orig);
    assert.equal(flipped, '4k3/4q3/8/8/8/8/8/4K3 b - -');
    assert.equal(
      computePositionFingerprints(orig).symmetryFingerprint,
      computePositionFingerprints(flipped).symmetryFingerprint,
    );

    // Horizontal mirror allowed when castling === '-', blocked when castling rights exist
    const noCastle = '4k3/8/8/8/8/8/R7/4K3 w - - 0 1';
    const hMir = mirrorFenFilesHorizontal(noCastle);
    assert.equal(hMir, '3k4/8/8/8/8/8/7R/3K4 w - -');
    assert.equal(
      computePositionFingerprints(noCastle).symmetryFingerprint,
      computePositionFingerprints(hMir!).symmetryFingerprint,
    );
    assert.equal(mirrorFenFilesHorizontal('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'), null);

    // PGN normalization strips comments, variations, NAGs, headers, move numbers
    const pgnA = '[Event "A"]\n1. e4 {best} e5 $1 (1... c5) 2. Nf3 Nc6 1-0';
    const pgnB = '1.e4 e5 2.Nf3 Nc6 *';
    assert.equal(normalizePgnForFingerprint(pgnA), normalizePgnForFingerprint(pgnB));
    assert.equal(computeNormalizedPgnFingerprint(pgnA), computeNormalizedPgnFingerprint(pgnB));
  });

  it('clusters transitive lineage/symmetry links and catches deliberate split leakage across dimensions', () => {
    const fenOrig = '4k3/8/8/8/8/8/4Q3/4K3 w - - 0 1';
    const fenFlip = flipFenColorsAndRanks(fenOrig);
    const fenDistinct = '6k1/5ppp/8/8/8/8/5PPP/6K1 w - - 0 1';

    const r1 = makeSyntheticTestRecord({ recordId: 'r1', gameId: 'g1', fen: fenOrig, normalizedPgnFingerprint: 'a'.repeat(64) });
    const r2 = makeSyntheticTestRecord({ recordId: 'r2', gameId: 'g2', fen: fenFlip, normalizedPgnFingerprint: 'b'.repeat(64) });
    const r3 = makeSyntheticTestRecord({ recordId: 'r3', gameId: 'g3', fen: fenDistinct, normalizedPgnFingerprint: 'c'.repeat(64) });

    // Union-Find MUST place r1 and r2 in the exact same splitGroup because fenOrig & fenFlip share symmetryFingerprint!
    const grouped = buildAtomicSplitGroups([r1, r2, r3]);
    assert.equal(grouped.groupCount, 2);
    assert.equal(grouped.groupIdMap.r1, grouped.groupIdMap.r2);
    assert.notEqual(grouped.groupIdMap.r1, grouped.groupIdMap.r3);

    // Deliberately leak r1 (train) and r2 (validation) -> LeakageGuard MUST reject!
    const tamperedSplit = {
      seed: 'bad',
      strategyVersion: 'manual',
      groupToSplit: { grp_g1: 'train' as const, grp_g2: 'validation' as const, grp_g3: 'external_locked_holdout' as const },
      countsBySplit: {
        train: { groups: 1, records: 1 },
        validation: { groups: 1, records: 1 },
        external_locked_holdout: { groups: 1, records: 1 },
      },
      externalHoldoutLocked: false,
      holdoutIdentifiersExposed: false as const,
    };
    const leak = checkSplitLeakage([r1, r2, r3], tamperedSplit);
    assert.equal(leak.ok, false);
    assert.ok(leak.violationsByDimension.symmetry_fingerprint >= 1);
    assert.ok(leak.violationsByDimension.cross_source_shared_position >= 1);

    // Deterministic split using atomic groups MUST have 0 leakage and reproduce identically.
    const s1 = createDeterministicGroupSplit([r1, r2, r3], { seed: 'v9-seed', externalHoldoutLocked: false });
    const s2 = createDeterministicGroupSplit([r1, r2, r3], { seed: 'v9-seed', externalHoldoutLocked: false });
    assert.deepEqual(s1.split.groupToSplit, s2.split.groupToSplit);
    assert.equal(checkSplitLeakage(s1.records, s1.split).ok, true);
  });
});

describe('ChessLab V9 Phase 4 — Metrics, Accuracy, Threshold Search & Approval Gate', () => {
  it('computes WDL, Expected Score, Classification metrics, correlations, group CIs, and insufficientData guards', () => {
    // Insufficient data guards
    const smallWdl = evaluateWdlCalibration([{ probs: [0.1, 0.2, 0.7], outcome: 2 }], { minSamples: 5 });
    assert.equal(smallWdl.insufficientData, true);

    const wdlSamples = Array.from({ length: 12 }, (_, i) => ({
      probs: (i % 3 === 0 ? [0.7, 0.2, 0.1] : i % 3 === 1 ? [0.2, 0.6, 0.2] : [0.1, 0.2, 0.7]) as [number, number, number],
      outcome: (i % 3) as 0 | 1 | 2,
    }));
    const wdl = evaluateWdlCalibration(wdlSamples, { minSamples: 10 });
    assert.equal(wdl.insufficientData, false);
    if (!wdl.insufficientData) {
      assert.ok(wdl.multiclassLogLoss > 0 && wdl.multiclassLogLoss < 1);
      assert.ok(wdl.multiclassBrierScore > 0 && wdl.multiclassBrierScore < 0.5);
      assert.ok(wdl.expectedCalibrationError >= 0 && wdl.expectedCalibrationError <= 1);
    }

    const es = evaluateExpectedScoreCalibration(
      Array.from({ length: 10 }, (_, i) => ({ predictedPct: 50 + i, actualPct: 48 + i })),
      { minSamples: 10 },
    );
    assert.equal(es.insufficientData, false);
    if (!es.insufficientData) {
      assert.ok(Math.abs(es.maePct - 2) < 1e-9);
      assert.ok(Math.abs(es.rmsePct - 2) < 1e-9);
      assert.ok(Math.abs(es.biasPct - 2) < 1e-9);
    }

    const cls = evaluateClassification(
      ['good', 'good', 'inaccuracy', 'blunder'],
      ['good', 'inaccuracy', 'inaccuracy', 'blunder'],
      ['good', 'inaccuracy', 'blunder'],
    );
    assert.equal(cls.insufficientData, false);
    if (!cls.insufficientData) {
      assert.equal(cls.perClass.good.precision, 1);
      assert.equal(cls.perClass.good.recall, 0.5);
      assert.equal(cls.perClass.blunder.f1, 1);
    }

    assert.ok(Math.abs((computePearsonCorrelation([1, 2, 3], [2, 4, 6]) ?? 0) - 1) < 1e-9);
    assert.ok(Math.abs((computeSpearmanRankCorrelation([1, 2, 3], [10, 100, 1000]) ?? 0) - 1) < 1e-9);

    const ci1 = groupClusterBootstrapCI(
      [
        { groupId: 'g1', value: 10 },
        { groupId: 'g2', value: 12 },
        { groupId: 'g3', value: 14 },
        { groupId: 'g4', value: 16 },
      ],
      (vals) => vals.reduce((a, b) => a + b, 0) / vals.length,
      { bootstrapSamples: 200, seed: 42 },
    );
    const ci2 = groupClusterBootstrapCI(
      [
        { groupId: 'g1', value: 10 },
        { groupId: 'g2', value: 12 },
        { groupId: 'g3', value: 14 },
        { groupId: 'g4', value: 16 },
      ],
      (vals) => vals.reduce((a, b) => a + b, 0) / vals.length,
      { bootstrapSamples: 200, seed: 42 },
    );
    assert.deepEqual(ci1, ci2);
    assert.equal('insufficientData' in ci1, false);
  });

  it('audits accuracy formula candidates strictly (accepts structural axioms, rejects violations)', () => {
    const goodCand = auditAccuracyFormulaCandidate({
      formulaId: 'synthetic_linear_probe',
      description: 'Test-only linear probe (NOT approved)',
      computeMoveAccuracy: ({ expectedScoreLossPct }) =>
        expectedScoreLossPct === null ? null : Math.max(0, Math.min(100, 100 - expectedScoreLossPct)),
    });
    assert.equal(goodCand.passedStructuralChecks, true);
    assert.equal(goodCand.empiricalFit.evaluated, false);

    const badCand = auditAccuracyFormulaCandidate({
      formulaId: 'bad_non_monotonic',
      description: 'Violates monotonicity & null safety',
      computeMoveAccuracy: ({ expectedScoreLossPct }) =>
        expectedScoreLossPct === null ? 50 : expectedScoreLossPct > 20 ? 95 : 40,
    });
    assert.equal(badCand.passedStructuralChecks, false);
    assert.ok(badCand.rejectionReasons.includes('violates_monotonicity_larger_loss_improved_accuracy'));
    assert.ok(badCand.rejectionReasons.includes('failed_null_propagation_for_unavailable_input'));
  });

  it('enforces OneShotHoldoutEvaluator lock & blocks real pipeline with no eligible dataset', () => {
    const uniqueFens = [
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
      'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
      'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
      'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
      'r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3',
      'r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4',
      'r1bqkbnr/1ppp1ppp/p1n5/4p3/B3P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 1 4',
      'r1bqkb1r/1ppp1ppp/p1n2n2/4p3/B3P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 2 5',
    ];
    const records = uniqueFens.map((fen, i) =>
      makeSyntheticTestRecord({
        recordId: `sr_${i}`,
        gameId: `sg_${i}`,
        fen,
        normalizedPgnFingerprint: i.toString(16).padStart(64, '0'),
        expectedScoreLossPct: i % 3 === 0 ? 1 : i % 3 === 1 ? 8 : 25,
        labels: { moveQualityClass: i % 3 === 0 ? 'good' : i % 3 === 1 ? 'inaccuracy' : 'blunder' },
      }),
    );

    const search = searchAndFreezeThresholds({
      trainRecords: records.slice(0, 3),
      validationRecords: records.slice(3, 6),
      candidates: [
        { candidateId: 'cand_a', orderedClasses: ['good', 'inaccuracy', 'blunder'], maxLossPctByClass: [3, 15] },
        { candidateId: 'cand_b', orderedClasses: ['good', 'inaccuracy', 'blunder'], maxLossPctByClass: [10, 30] },
      ],
      searchSeed: 'lock-test',
    });
    assert.equal(search.candidateProfile.status, 'CANDIDATE_FROZEN');
    assert.equal(search.candidateProfile.thresholds?.candidateId, 'cand_a');

    const lock = new OneShotHoldoutEvaluator();
    lock.evaluateOnce(search.candidateProfile, records.slice(6));
    assert.throws(() => lock.evaluateOnce(search.candidateProfile, records.slice(6)), /HOLDOUT_ALREADY_CONSUMED/);

    // Verify auditClassificationThresholds rejects low-support set
    const auditCls = auditClassificationThresholds({
      candidate: search.candidateProfile.thresholds!,
      losses: [1, 8, 25],
      trueLabels: ['good', 'inaccuracy', 'blunder'],
      minSupportPerClass: 10,
    });
    assert.equal(auditCls.approved, false);

    // Run full pipeline with NO eligible dataset -> honest BLOCKED output
    const blocked = runCalibrationPipeline({ dataset: null, splitSeed: 'v9-prod-check' });
    assert.equal(blocked.implementationStatus, 'IMPLEMENTATION_COMPLETE');
    assert.equal(blocked.calibrationStatus, 'CALIBRATION_BLOCKED');
    assert.equal(blocked.blockReason, 'CALIBRATION_BLOCKED_NO_ELIGIBLE_DATASET');
    assert.equal(blocked.activeProfile, null);
    assert.equal(blocked.accuracyStatus, 'PENDING_SPEC_AND_VALIDATION');
    assert.equal(blocked.approvedClassificationThresholds, null);
    const md = formatCalibrationSummaryMarkdown(blocked);
    assert.ok(md.includes('CALIBRATION_BLOCKED'));
    assert.ok(md.includes('IMPLEMENTATION_COMPLETE'));

    // Run pipeline with unlocked holdout -> refuses approval even if records pass eligibility!
    const unlockedDs: CalibrationDatasetV9 = {
      datasetVersion: '1.0.0-synthetic-test',
      taskType: 'move_quality',
      source: 'unit_test_unlocked',
      license: 'CC0-1.0',
      collectionMethod: 'human_annotation_test',
      collectedAtUtc: '2026-12-31T12:00:00Z',
      evaluatorIdentity: 'Stockfish-19',
      evaluatorSettings: { depth: 12 },
      referenceIsIndependent: true,
      externalHoldoutLocked: false,
      records,
    };
    const unlockedRes = runCalibrationPipeline({
      dataset: unlockedDs,
      splitSeed: 'unlock-test',
      thresholdCandidates: [{ candidateId: 'cand_a', orderedClasses: ['good', 'inaccuracy', 'blunder'], maxLossPctByClass: [3, 15] }],
    });
    assert.equal(unlockedRes.calibrationStatus, 'CALIBRATION_BLOCKED');
    assert.equal(unlockedRes.blockReason, 'CALIBRATION_BLOCKED_HOLDOUT_NOT_LOCKED');
    assert.equal(unlockedRes.activeProfile, null);
  });
});
