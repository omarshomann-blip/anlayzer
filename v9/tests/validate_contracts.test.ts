import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

type Side = 'w' | 'b';
type Wdl = { win: number; draw: number; loss: number };
type Score =
  | { kind: 'cp'; cpWhite: number }
  | { kind: 'mate'; mateInWhite: number }
  | { kind: 'terminal'; outcome: 'white_wins' | 'black_wins' | 'draw'; reason: string };

const V9_ROOT = path.resolve(process.cwd(), 'v9');
const readJson = (rel: string) => JSON.parse(fs.readFileSync(path.join(V9_ROOT, rel), 'utf8'));

function normalizeWdlToWhite(raw: Wdl, stm: Side): Wdl {
  for (const k of ['win', 'draw', 'loss'] as const) {
    const v = raw[k];
    if (!Number.isInteger(v) || v < 0 || v > 1000) {
      throw new Error(`Invalid wdl.${k}: ${v}`);
    }
  }
  if (raw.win + raw.draw + raw.loss !== 1000) {
    throw new Error(`WDL sum must equal 1000, got ${raw.win + raw.draw + raw.loss}`);
  }
  return stm === 'w'
    ? { win: raw.win, draw: raw.draw, loss: raw.loss }
    : { win: raw.loss, draw: raw.draw, loss: raw.win };
}

function expectedScorePctWhiteFromWdl(wdlWhite: Wdl): number {
  if (wdlWhite.win + wdlWhite.draw + wdlWhite.loss !== 1000) {
    throw new Error('WDL sum must equal 1000');
  }
  return (wdlWhite.win + 0.5 * wdlWhite.draw) / 10;
}

function classifyTransition(before: Score, after: Score, stm: Side): string {
  if (after.kind === 'terminal') return 'to_terminal';
  if (before.kind === 'terminal') return 'from_terminal';
  const sign = stm === 'w' ? 1 : -1;
  if (before.kind === 'cp' && after.kind === 'cp') return 'cp_to_cp';
  if (before.kind === 'cp' && after.kind === 'mate') {
    return after.mateInWhite * sign > 0 ? 'cp_to_mate_for' : 'cp_to_mate_against';
  }
  if (before.kind === 'mate' && after.kind === 'cp') {
    return before.mateInWhite * sign > 0 ? 'mate_for_to_cp' : 'mate_against_to_cp';
  }
  if (before.kind === 'mate' && after.kind === 'mate') {
    const bFor = before.mateInWhite * sign > 0;
    const aFor = after.mateInWhite * sign > 0;
    if (bFor && aFor) return 'mate_for_to_mate_for';
    if (bFor && !aFor) return 'mate_for_to_mate_against';
    if (!bFor && !aFor) return 'mate_against_to_mate_against';
    return 'mate_against_to_mate_for';
  }
  return 'unavailable';
}

function computeMoveMetrics(
  stm: Side,
  before: Score,
  after: Score,
  beforeExpW: number | null,
  afterExpW: number | null,
) {
  const lossTransitionKind = classifyTransition(before, after, stm);
  const cpLoss =
    lossTransitionKind === 'cp_to_cp' && before.kind === 'cp' && after.kind === 'cp'
      ? Math.max(0, stm === 'w' ? before.cpWhite - after.cpWhite : after.cpWhite - before.cpWhite)
      : null;

  let rawMoverExpectedScoreDeltaPct: number | null = null;
  let expectedScoreLossPct: number | null = null;
  if (beforeExpW !== null && afterExpW !== null) {
    if (beforeExpW < 0 || beforeExpW > 100 || afterExpW < 0 || afterExpW > 100) {
      throw new Error('expectedScorePctWhite out of [0, 100]');
    }
    const mb = stm === 'w' ? beforeExpW : 100 - beforeExpW;
    const ma = stm === 'w' ? afterExpW : 100 - afterExpW;
    rawMoverExpectedScoreDeltaPct = ma - mb;
    expectedScoreLossPct = Math.max(0, mb - ma);
  }
  return { lossTransitionKind, cpLoss, rawMoverExpectedScoreDeltaPct, expectedScoreLossPct };
}

function collectLocalRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const x of node) collectLocalRefs(x, out);
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === '$ref' && typeof v === 'string') out.push(v);
      else collectLocalRefs(v, out);
    }
  }
  return out;
}

describe('ChessLab V9 Phase 1 Foundation Contracts', () => {
  const version = readJson('VERSION.json');
  const params = readJson('config/params_v9.json');
  const schema = readJson('schemas/analysis_v9.schema.json');
  const golden = readJson('tests/golden_math_vectors.json');
  const tol: number = golden.tolerance;

  it('validates VERSION.json, params_v9.json, and strict isolation from V8/holdout', () => {
    assert.equal(version.major, 9);
    assert.equal(version.schemaVersion, '9.0.0');
    assert.equal(params.units.percentages.rangeMin, 0);
    assert.equal(params.units.percentages.rangeMax, 100);
    assert.equal(params.accuracy.status, 'PENDING_SPEC_AND_VALIDATION');
    assert.equal(params.accuracy.formulaId, null);
    assert.equal(params.accuracy.legacyV8CarryoverAllowed, false);
    assert.equal(params.wdlSupport.allowSynthesizedWdl, false);
    assert.equal(params.evaluationModel.mateScoreCapCp, null);
    assert.equal(params.calibrationPolicy.embedHoldoutIdsInPublicConfig, false);
    assert.equal(JSON.stringify(params).includes('winProbScale'), false);
    assert.equal(JSON.stringify(params).includes('holdout_opera_1858'), false);
  });

  it('validates Draft 2020-12 schema local refs and metric naming', () => {
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
    const defs = schema.$defs ?? {};
    for (const ref of collectLocalRefs(schema)) {
      assert.ok(ref.startsWith('#/$defs/'), `unexpected ref: ${ref}`);
      const name = ref.slice('#/$defs/'.length);
      assert.ok(name in defs, `missing $def: ${name}`);
    }
    const text = JSON.stringify(schema);
    assert.ok(text.includes('expectedScorePctWhite'));
    assert.equal(text.includes('winPctWhite'), false);
  });

  it('matches all hand-derived WDL normalization and expectedScorePctWhite vectors', () => {
    for (const v of golden.wdlNormalizationAndExpectedScore) {
      const norm = normalizeWdlToWhite(v.rawWdlSideToMove, v.sideToMove);
      assert.deepEqual(norm, v.expectedWdlWhite, v.id);
      const pct = expectedScorePctWhiteFromWdl(norm);
      assert.ok(Math.abs(pct - v.expectedScorePctWhite) <= tol, `${v.id}: got ${pct}`);
    }
  });

  it('satisfies White/Black symmetry invariants', () => {
    const [s1, s2] = golden.symmetryPairs;
    const pw = expectedScorePctWhiteFromWdl(s1.whiteSideWdl);
    const pb = expectedScorePctWhiteFromWdl(s1.blackSideWdl);
    assert.ok(Math.abs(pw - s1.expectedWhiteSidePct) <= tol);
    assert.ok(Math.abs(pb - s1.expectedBlackSidePct) <= tol);
    assert.ok(Math.abs(pw + pb - s1.expectedSumPct) <= tol);

    const rw = computeMoveMetrics('w', s2.whiteCase.before, s2.whiteCase.after, s2.whiteCase.before.expectedScorePctWhite, s2.whiteCase.after.expectedScorePctWhite);
    const rb = computeMoveMetrics('b', s2.blackCase.before, s2.blackCase.after, s2.blackCase.before.expectedScorePctWhite, s2.blackCase.after.expectedScorePctWhite);
    assert.equal(rw.cpLoss, s2.expectedCpLoss);
    assert.equal(rb.cpLoss, s2.expectedCpLoss);
    assert.ok(Math.abs((rw.expectedScoreLossPct ?? -1) - s2.expectedScoreLossPct) <= tol);
    assert.ok(Math.abs((rb.expectedScoreLossPct ?? -1) - s2.expectedScoreLossPct) <= tol);
    assert.ok(Math.abs((rw.rawMoverExpectedScoreDeltaPct ?? 999) - (rb.rawMoverExpectedScoreDeltaPct ?? -999)) <= tol);
  });

  it('matches all cp/mate/terminal/unavailable move loss vectors', () => {
    for (const v of golden.moveLossVectors) {
      const res = computeMoveMetrics(
        v.sideToMove,
        v.before.score,
        v.after.score,
        v.before.expectedScorePctWhite,
        v.after.expectedScorePctWhite,
      );
      assert.equal(res.lossTransitionKind, v.expectedTransitionKind, v.id);
      assert.equal(res.cpLoss, v.expectedCpLoss, v.id);
      if (v.expectedRawMoverDeltaPct === null) {
        assert.equal(res.rawMoverExpectedScoreDeltaPct, null, v.id);
      } else {
        assert.ok(Math.abs((res.rawMoverExpectedScoreDeltaPct ?? 999) - v.expectedRawMoverDeltaPct) <= tol, v.id);
      }
      if (v.expectedScoreLossPct === null) {
        assert.equal(res.expectedScoreLossPct, null, v.id);
      } else {
        assert.ok(Math.abs((res.expectedScoreLossPct ?? 999) - v.expectedScoreLossPct) <= tol, v.id);
      }
    }
  });

  it('rejects illegal WDL sums, negatives, and out-of-range percentages', () => {
    assert.throws(() => normalizeWdlToWhite({ win: 60, draw: 935, loss: 6 }, 'w'));
    assert.throws(() => normalizeWdlToWhite({ win: -1, draw: 1000, loss: 1 }, 'w'));
    assert.throws(() => computeMoveMetrics('w', { kind: 'cp', cpWhite: 0 }, { kind: 'cp', cpWhite: 0 }, 100.01, 50));
    assert.throws(() => computeMoveMetrics('w', { kind: 'cp', cpWhite: 0 }, { kind: 'cp', cpWhite: 0 }, -0.01, 50));
  });
});
