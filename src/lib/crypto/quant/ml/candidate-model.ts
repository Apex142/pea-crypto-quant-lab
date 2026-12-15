import { MlTriClassProbs, NUM_CLASSES, TrainingSample } from "./types";
import { computeNormalizedEntropy, predictWithParams } from "./features";
import { autoTuneHyperparams, MetaTunedHyperparams } from "./meta-tuner";
import { DualExpertEnsemble, fitHedgeEnsembleAndDrift } from "./hedge-drift";
import { fitHuberReturnHead } from "./return-head";
import { purgedTemporalSplit } from "./temporal-split";

export const CANDIDATE_RECIPE_VERSION = "Purged-Hedge-Return-v7";
const TEMPERATURES = [1, 1.15, 1.3, 1.5, 1.75, 2, 2.35, 2.75, 3.2];

function fitExperts(samples: TrainingSample[], meta: MetaTunedHyperparams, nowMs: number) {
  return fitHedgeEnsembleAndDrift(samples, meta.l2Slow, meta.l2Fast, nowMs, meta.fastHalfLifeDays);
}

export function predictEnsembleProbs(x: number[], dual: DualExpertEnsemble, temperature: number): MlTriClassProbs {
  const slow = predictWithParams(x, dual.slow.W, dual.slow.B, temperature);
  const fast = predictWithParams(x, dual.fast.W, dual.fast.B, temperature);
  const pLong = dual.summary.slowWeight * slow.pLong + dual.summary.fastWeight * fast.pLong;
  const pFlat = dual.summary.slowWeight * slow.pFlat + dual.summary.fastWeight * fast.pFlat;
  const pShort = Math.max(0, 1 - pLong - pFlat);
  return { pLong, pFlat, pShort, edgeLong: pLong - pShort, edgeShort: pShort - pLong,
    entropy: computeNormalizedEntropy(pLong, pFlat, pShort) };
}

/** One training recipe for both held-out evaluation and production refits.
 * Tuning and calibration use purged inner folds; no outer test observations enter fit().
 */
export function fitCandidateModel(samples: TrainingSample[], nowMs: number) {
  const inner = purgedTemporalSplit(samples, 0.7);
  const canCalibrate = inner.train.length >= 12 && inner.test.length >= 6;
  const tuningSamples = canCalibrate ? inner.train : samples;
  // Configuration never depends on the later promotion verdict.
  const metaParams = autoTuneHyperparams(tuningSamples, "ACTIVE", nowMs);
  let temperature = 1.25;
  if (canCalibrate) {
    const calibrationExperts = fitExperts(inner.train, metaParams, nowMs);
    let best = Infinity;
    for (const t of TEMPERATURES) {
      let score = 0;
      for (const s of inner.test) {
        const p = predictEnsembleProbs(s.x, calibrationExperts, t);
        const values = [p.pLong, p.pFlat, p.pShort];
        for (let c = 0; c < NUM_CLASSES; c++) score += (values[c] - (s.yClass === c ? 1 : 0)) ** 2;
        score -= 0.25 * Math.log(Math.max(1e-6, values[s.yClass]));
      }
      if (score < best) { best = score; temperature = t; }
    }
  }
  return { recipeVersion: CANDIDATE_RECIPE_VERSION, dual: fitExperts(samples, metaParams, nowMs),
    temperature, metaParams, returnHead: fitHuberReturnHead(samples, 6, 65, 0.05) };
}
