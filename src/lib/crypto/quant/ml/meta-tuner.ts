import { EMBARGO_MS, NUM_CLASSES, TrainingSample } from "./types";
import { predictWithParams } from "./features";
import { fitSoftmaxRidge } from "./softmax-ridge";

export interface MetaTunedHyperparams {
  l2Slow: number;
  l2Fast: number;
  fastHalfLifeDays: number;
  innerValBrier: number | null;
  tuned: boolean;
}

function reweightHalfLife(samples: TrainingSample[], halfLifeDays: number, nowMs: number): TrainingSample[] {
  return samples.map((s) => {
    const ageDays = Math.max(0, (nowMs - s.tsMs) / (24 * 3600_000));
    return { ...s, weight: Math.max(0.05, Math.exp((-Math.LN2 * ageDays) / halfLifeDays)) };
  });
}

/**
 * Strictly Causal Inner-Fold Auto-Hyperparameter Meta-Optimizer:
 * Runs ONLY inside the training window (never touches OOS!) using timestamp-grouped purged split.
 * Automatically adapts L2 regularization & fast-expert decay speed as sample count & regime volatility evolve.
 */
export function autoTuneHyperparams(
  trainSamples: TrainingSample[],
  promotionStatus: "SHADOW" | "ACTIVE",
  nowMs = Date.now()
): MetaTunedHyperparams {
  const fallback: MetaTunedHyperparams = {
    l2Slow: promotionStatus === "ACTIVE" ? 4.0 : 8.5,
    l2Fast: promotionStatus === "ACTIVE" ? 3.0 : 7.0,
    fastHalfLifeDays: 3,
    innerValBrier: null,
    tuned: false,
  };
  if (trainSamples.length < 36) return fallback;

  const bucketMap = new Map<number, TrainingSample[]>();
  for (const s of trainSamples) {
    const b = Math.floor(s.tsMs / (5 * 60_000));
    const arr = bucketMap.get(b) ?? [];
    arr.push(s);
    bucketMap.set(b, arr);
  }
  const ordered = Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map((x) => x[1]);
  if (ordered.length < 6) return fallback;

  const splitIdx = Math.max(3, Math.floor(ordered.length * 0.65));
  const rawInnerTrain = ordered.slice(0, splitIdx).flat();
  const innerVal = ordered.slice(splitIdx).flat();
  const valStartTs = innerVal[0]?.tsMs ?? nowMs;
  const innerTrain = rawInnerTrain.filter((s) => Math.max(s.tsMs + EMBARGO_MS, s.evaluatedAtMs) <= valStartTs);
  if (innerTrain.length < 12 || innerVal.length < 6) return fallback;

  const l2Grid = promotionStatus === "ACTIVE" ? [2.5, 4.5, 8.0] : [5.5, 8.5, 12.0];
  const hlGrid = [2, 3, 5];

  let bestScore = Number.POSITIVE_INFINITY;
  let bestL2 = fallback.l2Fast;
  let bestHl = fallback.fastHalfLifeDays;
  let bestBrier = 1.0;

  for (const l2 of l2Grid) {
    for (const hl of hlGrid) {
      const fit = fitSoftmaxRidge(reweightHalfLife(innerTrain, hl, nowMs), l2, 45, 0.08);
      let brierSum = 0;
      let nllSum = 0;
      for (const s of innerVal) {
        const p = predictWithParams(s.x, fit.W, fit.B, 1.15);
        const pArr = [p.pLong, p.pFlat, p.pShort];
        for (let c = 0; c < NUM_CLASSES; c++) {
          brierSum += (pArr[c] - (s.yClass === c ? 1 : 0)) ** 2;
        }
        nllSum += -Math.log(Math.max(1e-6, pArr[s.yClass]));
      }
      const brier = brierSum / innerVal.length;
      const obj = brier + 0.15 * (nllSum / innerVal.length);
      if (obj < bestScore) {
        bestScore = obj;
        bestL2 = l2;
        bestHl = hl;
        bestBrier = brier;
      }
    }
  }

  return {
    l2Slow: Number(Math.min(14, bestL2 * 1.35).toFixed(2)),
    l2Fast: bestL2,
    fastHalfLifeDays: bestHl,
    innerValBrier: Number(bestBrier.toFixed(4)),
    tuned: true,
  };
}
