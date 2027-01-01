/**
 * ChessLab V9 — Phase 4: Scientific Calibration Metrics & Group-Cluster Bootstrap CIs
 *
 * Covers:
 * - WDL: Multiclass Log Loss, Multiclass Brier Score, ECE, Reliability Diagram bins, class distribution.
 * - Expected Score: MAE, RMSE, probability-bin calibration.
 * - Move Classification: Confusion Matrix, per-class Precision/Recall/F1/FPR/support, Balanced Accuracy, Macro F1.
 * - Accuracy: Pearson/Spearman correlation, Bias, Monotonicity, Sensitivity, Stability.
 * - Group-level cluster bootstrap confidence intervals (NEVER row-level resampling!).
 */
import type {
  ClassificationClassMetrics,
  ClassificationEvaluation,
  ConfidenceInterval,
  InsufficientDataResult,
  ReliabilityBin,
} from './types';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function groupClusterBootstrapCI<T>(
  items: Array<{ groupId: string; value: T }>,
  metricFn: (sample: T[]) => number,
  options?: { bootstrapSamples?: number; seed?: number; minGroups?: number },
): ConfidenceInterval | InsufficientDataResult {
  const bootstrapSamples = options?.bootstrapSamples ?? 500;
  const seed = options?.seed ?? 902026;
  const minGroups = options?.minGroups ?? 3;

  const byGroup = new Map<string, T[]>();
  for (const it of items) {
    const arr = byGroup.get(it.groupId) ?? [];
    arr.push(it.value);
    byGroup.set(it.groupId, arr);
  }
  const groupKeys = Array.from(byGroup.keys()).sort();
  if (groupKeys.length < minGroups) {
    return {
      insufficientData: true,
      reason: `Need at least ${minGroups} distinct groups for cluster bootstrap CI, got ${groupKeys.length}.`,
      sampleCount: items.length,
      requiredMin: minGroups,
    };
  }

  const rng = mulberry32(seed);
  const estimates: number[] = [];
  for (let b = 0; b < bootstrapSamples; b += 1) {
    const resampled: T[] = [];
    for (let i = 0; i < groupKeys.length; i += 1) {
      const pick = groupKeys[Math.floor(rng() * groupKeys.length)];
      const vals = byGroup.get(pick)!;
      for (const v of vals) resampled.push(v);
    }
    const m = metricFn(resampled);
    if (Number.isFinite(m)) estimates.push(m);
  }
  if (estimates.length === 0) {
    return {
      insufficientData: true,
      reason: 'Bootstrap produced no finite estimates.',
      sampleCount: items.length,
      requiredMin: minGroups,
    };
  }
  estimates.sort((a, b) => a - b);
  const mean = estimates.reduce((s, v) => s + v, 0) / estimates.length;
  const loIdx = Math.max(0, Math.floor(0.025 * (estimates.length - 1)));
  const hiIdx = Math.min(estimates.length - 1, Math.ceil(0.975 * (estimates.length - 1)));
  return {
    mean,
    lower95: estimates[loIdx],
    upper95: estimates[hiIdx],
    bootstrapSamples: estimates.length,
    groupCount: groupKeys.length,
  };
}

export interface WdlSample {
  probs: [number, number, number]; // [pBlackWin, pDraw, pWhiteWin], sum ~= 1
  outcome: 0 | 1 | 2;
}

export function evaluateWdlCalibration(
  samples: WdlSample[],
  options?: { minSamples?: number; numBins?: number },
):
  | InsufficientDataResult
  | {
      insufficientData: false;
      sampleCount: number;
      multiclassLogLoss: number;
      multiclassBrierScore: number;
      expectedCalibrationError: number;
      classDistribution: { blackWin: number; draw: number; whiteWin: number };
      reliabilityBins: ReliabilityBin[];
    } {
  const minSamples = options?.minSamples ?? 10;
  const numBins = options?.numBins ?? 10;
  if (samples.length < minSamples) {
    return {
      insufficientData: true,
      reason: `Need at least ${minSamples} WDL samples, got ${samples.length}.`,
      sampleCount: samples.length,
      requiredMin: minSamples,
    };
  }

  const eps = 1e-15;
  let logLossSum = 0;
  let brierSum = 0;
  const counts = [0, 0, 0];

  // Top-label confidence ECE for multiclass reliability
  const binBuckets: Array<{ preds: number[]; correct: number[] }> = Array.from(
    { length: numBins },
    () => ({ preds: [], correct: [] }),
  );

  for (const s of samples) {
    const [p0, p1, p2] = s.probs;
    const sum = p0 + p1 + p2;
    if (!Number.isFinite(sum) || Math.abs(sum - 1) > 1e-3 || p0 < 0 || p1 < 0 || p2 < 0) {
      throw new Error(`INVALID_WDL_PROB_VECTOR: ${JSON.stringify(s.probs)}`);
    }
    counts[s.outcome] += 1;
    const pTrue = Math.min(1 - eps, Math.max(eps, s.probs[s.outcome]));
    logLossSum += -Math.log(pTrue);

    for (let k = 0; k < 3; k += 1) {
      const y = s.outcome === k ? 1 : 0;
      const diff = s.probs[k] - y;
      brierSum += diff * diff;
    }

    let maxIdx = 0;
    if (s.probs[1] > s.probs[maxIdx]) maxIdx = 1;
    if (s.probs[2] > s.probs[maxIdx]) maxIdx = 2;
    const conf = s.probs[maxIdx];
    const binIdx = Math.min(numBins - 1, Math.floor(conf * numBins));
    binBuckets[binIdx].preds.push(conf);
    binBuckets[binIdx].correct.push(maxIdx === s.outcome ? 1 : 0);
  }

  let ece = 0;
  const reliabilityBins: ReliabilityBin[] = binBuckets.map((b, i) => {
    const rangeMin = i / numBins;
    const rangeMax = (i + 1) / numBins;
    if (b.preds.length === 0) {
      return { binIndex: i, rangeMin, rangeMax, count: 0, meanPredicted: null, meanObserved: null, absGap: null };
    }
    const meanPredicted = b.preds.reduce((s, v) => s + v, 0) / b.preds.length;
    const meanObserved = b.correct.reduce((s, v) => s + v, 0) / b.correct.length;
    const absGap = Math.abs(meanPredicted - meanObserved);
    ece += (b.preds.length / samples.length) * absGap;
    return { binIndex: i, rangeMin, rangeMax, count: b.preds.length, meanPredicted, meanObserved, absGap };
  });

  return {
    insufficientData: false,
    sampleCount: samples.length,
    multiclassLogLoss: logLossSum / samples.length,
    multiclassBrierScore: brierSum / samples.length,
    expectedCalibrationError: ece,
    classDistribution: {
      blackWin: counts[0] / samples.length,
      draw: counts[1] / samples.length,
      whiteWin: counts[2] / samples.length,
    },
    reliabilityBins,
  };
}

export interface ExpectedScoreSample {
  predictedPct: number; // 0..100
  actualPct: number; // 0..100
}

export function evaluateExpectedScoreCalibration(
  samples: ExpectedScoreSample[],
  options?: { minSamples?: number; numBins?: number },
):
  | InsufficientDataResult
  | {
      insufficientData: false;
      sampleCount: number;
      maePct: number;
      rmsePct: number;
      biasPct: number;
      bins: ReliabilityBin[];
    } {
  const minSamples = options?.minSamples ?? 10;
  const numBins = options?.numBins ?? 10;
  if (samples.length < minSamples) {
    return {
      insufficientData: true,
      reason: `Need at least ${minSamples} expected-score samples, got ${samples.length}.`,
      sampleCount: samples.length,
      requiredMin: minSamples,
    };
  }

  let absErr = 0;
  let sqErr = 0;
  let signedErr = 0;
  const buckets: Array<{ preds: number[]; obs: number[] }> = Array.from(
    { length: numBins },
    () => ({ preds: [], obs: [] }),
  );

  for (const s of samples) {
    const err = s.predictedPct - s.actualPct;
    absErr += Math.abs(err);
    sqErr += err * err;
    signedErr += err;
    const binIdx = Math.min(numBins - 1, Math.max(0, Math.floor((s.predictedPct / 100) * numBins)));
    buckets[binIdx].preds.push(s.predictedPct);
    buckets[binIdx].obs.push(s.actualPct);
  }

  const bins: ReliabilityBin[] = buckets.map((b, i) => {
    const rangeMin = (i * 100) / numBins;
    const rangeMax = ((i + 1) * 100) / numBins;
    if (b.preds.length === 0) {
      return { binIndex: i, rangeMin, rangeMax, count: 0, meanPredicted: null, meanObserved: null, absGap: null };
    }
    const meanPredicted = b.preds.reduce((x, y) => x + y, 0) / b.preds.length;
    const meanObserved = b.obs.reduce((x, y) => x + y, 0) / b.obs.length;
    return {
      binIndex: i,
      rangeMin,
      rangeMax,
      count: b.preds.length,
      meanPredicted,
      meanObserved,
      absGap: Math.abs(meanPredicted - meanObserved),
    };
  });

  return {
    insufficientData: false,
    sampleCount: samples.length,
    maePct: absErr / samples.length,
    rmsePct: Math.sqrt(sqErr / samples.length),
    biasPct: signedErr / samples.length,
    bins,
  };
}

export function evaluateClassification(
  yTrue: string[],
  yPred: string[],
  classes: string[],
  options?: { minSamples?: number },
): ClassificationEvaluation | InsufficientDataResult {
  const minSamples = options?.minSamples ?? 1;
  if (yTrue.length !== yPred.length) {
    throw new Error('CLASSIFICATION_LENGTH_MISMATCH');
  }
  if (yTrue.length < minSamples) {
    return {
      insufficientData: true,
      reason: `Need at least ${minSamples} classification samples, got ${yTrue.length}.`,
      sampleCount: yTrue.length,
      requiredMin: minSamples,
    };
  }

  const idxMap = new Map<string, number>();
  classes.forEach((c, i) => idxMap.set(c, i));
  const k = classes.length;
  const matrix: number[][] = Array.from({ length: k }, () => Array(k).fill(0));
  let correctTotal = 0;

  for (let i = 0; i < yTrue.length; i += 1) {
    const ti = idxMap.get(yTrue[i]);
    const pi = idxMap.get(yPred[i]);
    if (ti === undefined || pi === undefined) continue;
    matrix[ti][pi] += 1;
    if (ti === pi) correctTotal += 1;
  }

  const perClass: Record<string, ClassificationClassMetrics> = {};
  let recallSum = 0;
  let recallCount = 0;
  let f1Sum = 0;
  let f1Count = 0;

  for (let c = 0; c < k; c += 1) {
    const tp = matrix[c][c];
    let fn = 0;
    let fp = 0;
    for (let j = 0; j < k; j += 1) {
      if (j !== c) {
        fn += matrix[c][j];
        fp += matrix[j][c];
      }
    }
    const support = tp + fn;
    const tn = yTrue.length - tp - fn - fp;
    const precision = tp + fp > 0 ? tp / (tp + fp) : null;
    const recall = tp + fn > 0 ? tp / (tp + fn) : null;
    const f1 =
      precision !== null && recall !== null && precision + recall > 0
        ? (2 * precision * recall) / (precision + recall)
        : null;
    const fpr = fp + tn > 0 ? fp / (fp + tn) : null;

    if (recall !== null) {
      recallSum += recall;
      recallCount += 1;
    }
    if (f1 !== null) {
      f1Sum += f1;
      f1Count += 1;
    }

    perClass[classes[c]] = {
      className: classes[c],
      support,
      tp,
      fp,
      fn,
      tn,
      precision,
      recall,
      f1,
      fpr,
    };
  }

  return {
    insufficientData: false,
    sampleCount: yTrue.length,
    classes: [...classes],
    confusionMatrix: matrix,
    perClass,
    balancedAccuracy: recallCount > 0 ? recallSum / recallCount : 0,
    macroF1: f1Count > 0 ? f1Sum / f1Count : 0,
    overallAccuracy: yTrue.length > 0 ? correctTotal / yTrue.length : 0,
  };
}

export function computePearsonCorrelation(x: number[], y: number[]): number | null {
  if (x.length !== y.length || x.length < 2) return null;
  const mx = x.reduce((s, v) => s + v, 0) / x.length;
  const my = y.reduce((s, v) => s + v, 0) / y.length;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < x.length; i += 1) {
    const vx = x[i] - mx;
    const vy = y[i] - my;
    num += vx * vy;
    dx += vx * vx;
    dy += vy * vy;
  }
  const denom = Math.sqrt(dx * dy);
  return denom === 0 ? null : num / denom;
}

function rankArray(values: number[]): number[] {
  const indexed = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let i = 0;
  while (i < indexed.length) {
    let j = i;
    while (j + 1 < indexed.length && indexed[j + 1].v === indexed[i].v) j += 1;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[indexed[k].i] = avgRank;
    i = j + 1;
  }
  return ranks;
}

export function computeSpearmanRankCorrelation(x: number[], y: number[]): number | null {
  if (x.length !== y.length || x.length < 2) return null;
  return computePearsonCorrelation(rankArray(x), rankArray(y));
}

export function evaluateMonotonicityNonIncreasing(losses: number[], scores: number[]): boolean {
  const pairs = losses.map((l, i) => ({ l, s: scores[i] })).sort((a, b) => a.l - b.l);
  for (let i = 1; i < pairs.length; i += 1) {
    if (pairs[i].l >= pairs[i - 1].l && pairs[i].s > pairs[i - 1].s + 1e-12) {
      return false;
    }
  }
  return true;
}
