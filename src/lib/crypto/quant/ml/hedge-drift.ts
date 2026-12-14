import {
  DriftMonitorSummary,
  EMBARGO_MS,
  HedgeEnsembleSummary,
  NUM_CLASSES,
  TrainingSample,
} from "./types";
import { clip, predictWithParams } from "./features";
import { fitSoftmaxRidge } from "./softmax-ridge";

export interface DualExpertEnsemble {
  slow: { W: [number[], number[], number[]]; B: [number, number, number] };
  fast: { W: [number[], number[], number[]]; B: [number, number, number] };
  summary: HedgeEnsembleSummary;
  drift: DriftMonitorSummary;
}

function reweightSamplesByHalfLife(samples: TrainingSample[], halfLifeDays: number, nowMs: number): TrainingSample[] {
  return samples.map((s) => {
    const ageDays = Math.max(0, (nowMs - s.tsMs) / (24 * 3600_000));
    return { ...s, weight: Math.max(0.05, Math.exp((-Math.LN2 * ageDays) / halfLifeDays)) };
  });
}

function brierLoss(p: [number, number, number], yClass: 0 | 1 | 2): number {
  let loss = 0;
  for (let c = 0; c < NUM_CLASSES; c++) {
    loss += (p[c] - (yClass === c ? 1 : 0)) ** 2;
  }
  return loss;
}

/**
 * Dual-Speed Hedge Online Ensemble (Slow 14d + Fast 3d) + Page-Hinkley Regime Drift Detector.
 * Groups samples by 15-minute timestamp buckets so 32 coins at one timestamp count as ONE
 * time step (zero cross-sectional over-aging!).
 */
export function fitHedgeEnsembleAndDrift(
  samples: TrainingSample[],
  l2Slow = 4.5,
  l2Fast = 3.0,
  nowMs = Date.now(),
  fastHalfLifeDays = 3
): DualExpertEnsemble {
  const slowSamples = reweightSamplesByHalfLife(samples, 14, nowMs);
  const fastSamples = reweightSamplesByHalfLife(samples, fastHalfLifeDays, nowMs);

  const slowFit = fitSoftmaxRidge(slowSamples, l2Slow, 65, 0.08);
  const fastFit = fitSoftmaxRidge(fastSamples, l2Fast, 65, 0.08);

  // Evaluate Hedge multiplicative weights + Page-Hinkley drift on trailing 35% unseen timestamp buckets
  const bucketMap = new Map<number, TrainingSample[]>();
  for (const s of samples) {
    const b = Math.floor(s.tsMs / (15 * 60_000));
    const arr = bucketMap.get(b) ?? [];
    arr.push(s);
    bucketMap.set(b, arr);
  }
  const orderedBuckets = Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map((x) => x[1]);

  if (orderedBuckets.length < 6) {
    return {
      slow: slowFit,
      fast: fastFit,
      summary: { slowWeight: 0.65, fastWeight: 0.35, timestampBucketsEvaluated: orderedBuckets.length },
      drift: {
        status: "STABLE",
        pageHinkleyStat: 0,
        threshold: 0.45,
        riskDampener: 1.0,
        detail: "Régime stable (historique de buckets en construction).",
      },
    };
  }

  // Fit sub-experts on first 60% of buckets so Hedge + Page-Hinkley run strictly prequentially
  const splitBucket = Math.max(3, Math.floor(orderedBuckets.length * 0.6));
  const firstEvalTs = orderedBuckets[splitBucket]?.[0]?.tsMs ?? Infinity;
  const preTrain = orderedBuckets.slice(0, splitBucket).flat()
    .filter((s) => Math.max(s.tsMs + EMBARGO_MS, s.evaluatedAtMs) < firstEvalTs);
  const evalBuckets = orderedBuckets.slice(splitBucket);
  const preSlow = fitSoftmaxRidge(reweightSamplesByHalfLife(preTrain, 14, nowMs), l2Slow, 50, 0.08);
  const preFast = fitSoftmaxRidge(reweightSamplesByHalfLife(preTrain, fastHalfLifeDays, nowMs), l2Fast, 50, 0.08);

  let wSlow = 0.6;
  let wFast = 0.4;
  const eta = 1.25;

  // Page-Hinkley drift detector on prequential timestamp-aggregated ensemble Brier loss
  let phMean = 0;
  let phCum = 0;
  let phMin = 0;
  let phMaxDiff = 0;
  const phDelta = 0.03;
  const phThreshold = 0.45;

  evalBuckets.forEach((bucketSamples, idx) => {
    let lSlow = 0;
    let lFast = 0;
    let lEns = 0;
    for (const s of bucketSamples) {
      const ps = predictWithParams(s.x, preSlow.W, preSlow.B, 1.0);
      const pf = predictWithParams(s.x, preFast.W, preFast.B, 1.0);
      const pS: [number, number, number] = [ps.pLong, ps.pFlat, ps.pShort];
      const pF: [number, number, number] = [pf.pLong, pf.pFlat, pf.pShort];
      const pE: [number, number, number] = [
        wSlow * pS[0] + wFast * pF[0],
        wSlow * pS[1] + wFast * pF[1],
        wSlow * pS[2] + wFast * pF[2],
      ];
      lSlow += brierLoss(pS, s.yClass);
      lFast += brierLoss(pF, s.yClass);
      lEns += brierLoss(pE, s.yClass);
    }
    const n = bucketSamples.length || 1;
    const meanSlow = clip(lSlow / n, 0, 2);
    const meanFast = clip(lFast / n, 0, 2);
    const meanEns = clip(lEns / n, 0, 2);

    // Hedge multiplicative weight update
    wSlow *= Math.exp(-eta * meanSlow);
    wFast *= Math.exp(-eta * meanFast);
    const wSum = wSlow + wFast || 1;
    wSlow = clip(wSlow / wSum, 0.2, 0.8);
    wFast = Number((1 - wSlow).toFixed(4));

    // Page-Hinkley update
    phMean += (meanEns - phMean) / (idx + 1);
    phCum += meanEns - phMean - phDelta;
    if (phCum < phMin) phMin = phCum;
    const diff = phCum - phMin;
    if (diff > phMaxDiff) phMaxDiff = diff;
  });

  const driftAlert = phMaxDiff > phThreshold;
  if (driftAlert) {
    // Shift toward Fast 3d expert during detected regime shift
    wFast = Math.max(wFast, 0.65);
    wSlow = Number((1 - wFast).toFixed(4));
  }

  return {
    slow: slowFit,
    fast: fastFit,
    summary: {
      slowWeight: Number(wSlow.toFixed(3)),
      fastWeight: Number(wFast.toFixed(3)),
      timestampBucketsEvaluated: evalBuckets.length,
    },
    drift: {
      status: driftAlert ? "DRIFT_ALERT" : "STABLE",
      pageHinkleyStat: Number(phMaxDiff.toFixed(3)),
      threshold: phThreshold,
      riskDampener: driftAlert ? 0.78 : 1.0,
      detail: driftAlert
        ? `Rupture de régime détectée (PH=${phMaxDiff.toFixed(2)} > ${phThreshold}) → bascule Expert Rapide 3j + risque 0,78×.`
        : `Régime stable (PH=${phMaxDiff.toFixed(2)} / ${phThreshold}) — Hedge Slow ${Math.round(wSlow * 100)}% / Fast ${Math.round(wFast * 100)}%.`,
    },
  };
}
