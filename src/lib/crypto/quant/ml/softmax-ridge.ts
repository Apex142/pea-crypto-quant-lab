import {
  CLASS_FLAT,
  CLASS_LONG,
  CLASS_SHORT,
  NUM_CLASSES,
  NUM_FEATURES,
  OnlineMlOosMetrics,
  TrainingSample,
} from "./types";
import { clip, predictWithParams, PRIOR_B, PRIOR_W } from "./features";
import { purgedTemporalSplit } from "./temporal-split";

export interface SoftmaxRidgeParams {
  W: [number[], number[], number[]];
  B: [number, number, number];
  temperature: number;
}

/**
 * Fits 3-class Softmax Logistic Regression with L2 shrinkage toward Bayesian priors
 * and exponential time-decay weighting (non-stationary crypto regimes).
 */
export function fitSoftmaxRidge(
  samples: TrainingSample[],
  l2Prior = 4.0,
  epochs = 70,
  lr = 0.08
): { W: [number[], number[], number[]]; B: [number, number, number] } {
  const W: [number[], number[], number[]] = [[...PRIOR_W[0]], [...PRIOR_W[1]], [...PRIOR_W[2]]];
  const B: [number, number, number] = [...PRIOR_B];
  if (samples.length === 0) return { W, B };

  const totalW = samples.reduce((s, a) => s + a.weight, 0) || 1;

  for (let epoch = 0; epoch < epochs; epoch++) {
    const gW: [number[], number[], number[]] = [
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
    ];
    const gB: [number, number, number] = [0, 0, 0];

    for (const s of samples) {
      const probs = predictWithParams(s.x, W, B, 1.0);
      const pArr = [probs.pLong, probs.pFlat, probs.pShort];
      for (let c = 0; c < NUM_CLASSES; c++) {
        const diff = (pArr[c] - (s.yClass === c ? 1 : 0)) * s.weight;
        gB[c] += diff;
        for (let j = 0; j < NUM_FEATURES; j++) {
          gW[c][j] += diff * s.x[j];
        }
      }
    }

    const step = lr / (1 + epoch * 0.015);
    for (let c = 0; c < NUM_CLASSES; c++) {
      const regB = (l2Prior * 0.5 * (B[c] - PRIOR_B[c])) / totalW;
      B[c] = clip(B[c] - step * (gB[c] / totalW + regB), -2.5, 2.5);
      for (let j = 0; j < NUM_FEATURES; j++) {
        const regW = (l2Prior * (W[c][j] - PRIOR_W[c][j])) / totalW;
        W[c][j] = clip(W[c][j] - step * (gW[c][j] / totalW + regW), -2.5, 2.5);
      }
    }
  }

  return { W, B };
}

/**
 * Causal Post-Hoc Temperature Scaling fitted strictly on a held-out calibration slice
 * of the TRAINING window (zero OOS leakage!). Eliminates softmax overconfidence and
 * lowers Expected Calibration Error (ECE) + Brier Score.
 */
export function calibrateTemperature(
  trainSamples: TrainingSample[],
  _W?: [number[], number[], number[]],
  _B?: [number, number, number]
): number {
  if (trainSamples.length < 16) return 1.25;
  // Strictly out-of-fold inside the training window (never touches OOS!):
  // Fit sub-model on first 70% of train, optimize temperature T >= 1.0 on unseen trailing 30% of train.
  const { train: subTrain, test: calSlice } = purgedTemporalSplit(trainSamples, 0.7);
  if (subTrain.length < 8 || calSlice.length < 4) return 1.25;

  const subFit = fitSoftmaxRidge(subTrain, 4.0, 55, 0.08);
  const grid = [1.0, 1.15, 1.3, 1.5, 1.75, 2.0, 2.35, 2.75, 3.2];
  let bestT = 1.25;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const T of grid) {
    let brier = 0;
    let nll = 0;
    for (const s of calSlice) {
      const p = predictWithParams(s.x, subFit.W, subFit.B, T);
      const pArr = [p.pLong, p.pFlat, p.pShort];
      for (let c = 0; c < NUM_CLASSES; c++) {
        const y = s.yClass === c ? 1 : 0;
        brier += (pArr[c] - y) ** 2;
      }
      nll += -Math.log(Math.max(1e-6, pArr[s.yClass]));
    }
    const obj = brier / calSlice.length + 0.25 * (nll / calSlice.length);
    if (obj < bestScore) {
      bestScore = obj;
      bestT = T;
    }
  }
  return bestT;
}

export function evaluateOosMetrics(
  oosSamples: TrainingSample[],
  W: [number[], number[], number[]],
  B: [number, number, number],
  classPriorProbs: [number, number, number],
  temperature = 1.0,
  predictor?: (sample: TrainingSample) => { pLong: number; pFlat: number; pShort: number }
): Omit<OnlineMlOosMetrics, "purgedCount"> {
  if (oosSamples.length === 0) {
    return {
      oosSamples: 0,
      brierOos: null,
      brierPriorOos: null,
      brierSkillScore: null,
      logLossOos: null,
      eceOos: null,
      directionalAccuracyOosPct: null,
      calibratedTemperature: temperature,
    };
  }

  let brierSum = 0;
  let brierPriorSum = 0;
  let logLossSum = 0;
  let dirTotal = 0;
  let dirCorrect = 0;
  const bins = Array.from({ length: 5 }, () => ({ count: 0, confSum: 0, accSum: 0 }));

  for (const s of oosSamples) {
    const p = predictor ? predictor(s) : predictWithParams(s.x, W, B, temperature);
    const pArr = [p.pLong, p.pFlat, p.pShort];
    let bModel = 0;
    let bPrior = 0;
    for (let c = 0; c < NUM_CLASSES; c++) {
      const y = s.yClass === c ? 1 : 0;
      bModel += (pArr[c] - y) ** 2;
      bPrior += (classPriorProbs[c] - y) ** 2;
    }
    brierSum += bModel;
    brierPriorSum += bPrior;
    logLossSum += -Math.log(Math.max(1e-6, pArr[s.yClass]));

    const predClass = pArr[0] >= pArr[1] && pArr[0] >= pArr[2] ? 0 : pArr[2] >= pArr[1] ? 2 : 1;
    const maxConf = Math.max(pArr[0], pArr[1], pArr[2]);
    const binIdx = Math.min(4, Math.floor(maxConf * 5));
    bins[binIdx].count += 1;
    bins[binIdx].confSum += maxConf;
    bins[binIdx].accSum += predClass === s.yClass ? 1 : 0;

    if (s.yClass !== CLASS_FLAT) {
      dirTotal++;
      const dirPred = p.pLong >= p.pShort ? CLASS_LONG : CLASS_SHORT;
      if (dirPred === s.yClass) dirCorrect++;
    }
  }

  const n = oosSamples.length;
  const brierOos = brierSum / n;
  const brierPriorOos = brierPriorSum / n;
  const brierSkillScore = brierPriorOos > 1e-6 ? 1 - brierOos / brierPriorOos : 0;
  const logLossOos = logLossSum / n;

  let ece = 0;
  for (const b of bins) {
    if (b.count > 0) {
      ece += (b.count / n) * Math.abs(b.accSum / b.count - b.confSum / b.count);
    }
  }

  return {
    oosSamples: n,
    brierOos: Number(brierOos.toFixed(4)),
    brierPriorOos: Number(brierPriorOos.toFixed(4)),
    brierSkillScore: Number(brierSkillScore.toFixed(4)),
    logLossOos: Number(logLossOos.toFixed(4)),
    eceOos: Number(ece.toFixed(4)),
    directionalAccuracyOosPct: dirTotal > 0 ? Number(((dirCorrect / dirTotal) * 100).toFixed(1)) : null,
    calibratedTemperature: Number(temperature.toFixed(2)),
  };
}
