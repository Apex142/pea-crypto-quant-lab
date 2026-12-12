import { DIRECTIONAL_HURDLE_PCT, ExpectedReturnPrediction, NUM_FEATURES, TrainingSample } from "./types";
import { clip } from "./features";

export interface HuberReturnModel {
  w: number[];
  b: number;
  residualVolPct: number;
  blockSePct: number;
}

const HUBER_DELTA_PCT = 2.5;

/**
 * Dual-Head Online Expected Return Regressor (Huber-Loss + L2 Ridge Shrinkage).
 * Predicts raw asset return m(x) in % while keeping Huber robustness against crypto outlier spikes
 * and preserving unclipped residual volatility sigma_res for scientific Kelly risk sizing.
 */
export function fitHuberReturnHead(
  samples: TrainingSample[],
  l2 = 6.0,
  epochs = 65,
  lr = 0.05
): HuberReturnModel {
  const w = new Array<number>(NUM_FEATURES).fill(0);
  let b = 0;
  if (samples.length < 6) {
    return { w, b: 0, residualVolPct: 2.8, blockSePct: 0.7 };
  }

  const totalW = samples.reduce((s, a) => s + a.weight, 0) || 1;
  for (let epoch = 0; epoch < epochs; epoch++) {
    const gw = new Array<number>(NUM_FEATURES).fill(0);
    let gb = 0;
    for (const s of samples) {
      let pred = b;
      for (let j = 0; j < NUM_FEATURES; j++) pred += w[j] * s.x[j];
      const err = pred - clip(s.realizedReturnPct, -12, 12);
      const huberGrad =
        Math.abs(err) <= HUBER_DELTA_PCT ? err : HUBER_DELTA_PCT * Math.sign(err);
      const wGrad = huberGrad * s.weight;
      gb += wGrad;
      for (let j = 0; j < NUM_FEATURES; j++) gw[j] += wGrad * s.x[j];
    }

    const step = lr / (1 + epoch * 0.02);
    b = clip(b - step * (gb / totalW + (l2 * 0.25 * b) / totalW), -4, 4);
    for (let j = 0; j < NUM_FEATURES; j++) {
      w[j] = clip(w[j] - step * (gw[j] / totalW + (l2 * w[j]) / totalW), -2.5, 2.5);
    }
  }

  // Unclipped residual standard deviation (preserves fat tails for Kelly sizing)
  let sqErrSum = 0;
  const bucketMeans = new Map<number, { sum: number; count: number }>();
  for (const s of samples) {
    let pred = b;
    for (let j = 0; j < NUM_FEATURES; j++) pred += w[j] * s.x[j];
    const r = s.realizedReturnPct - pred;
    sqErrSum += s.weight * r * r;
    const bucket = Math.floor(s.tsMs / (15 * 60_000));
    const bm = bucketMeans.get(bucket) ?? { sum: 0, count: 0 };
    bm.sum += r;
    bm.count += 1;
    bucketMeans.set(bucket, bm);
  }
  const residualVolPct = clip(Math.sqrt(sqErrSum / totalW), 0.8, 12.0);
  // Block standard error across independent timestamp buckets (accounts for cross-crypto correlation!)
  const nBlocks = Math.max(2, bucketMeans.size);
  let blockVar = 0;
  for (const bm of bucketMeans.values()) {
    const m = bm.sum / bm.count;
    blockVar += m * m;
  }
  const blockSePct = clip(Math.sqrt(blockVar / nBlocks) / Math.sqrt(nBlocks), 0.12, 2.5);

  return {
    w,
    b,
    residualVolPct: Number(residualVolPct.toFixed(3)),
    blockSePct: Number(blockSePct.toFixed(3)),
  };
}

export function predictExpectedReturnFromHead(
  x: number[],
  model: HuberReturnModel,
  side: "LONG" | "SHORT",
  roundTripCostPct = DIRECTIONAL_HURDLE_PCT
): ExpectedReturnPrediction {
  let raw = model.b;
  for (let j = 0; j < NUM_FEATURES; j++) raw += model.w[j] * x[j];
  raw = clip(raw, -8, 8);
  const signed = side === "SHORT" ? -raw : raw;
  const net = signed - roundTripCostPct;
  const lcb = net - 0.85 * model.blockSePct;
  return {
    expectedRawReturnPct: Number(raw.toFixed(3)),
    expectedNetReturnPct: Number(net.toFixed(3)),
    lowerBoundNetPct: Number(lcb.toFixed(3)),
    residualVolPct: model.residualVolPct,
    positiveExpectancy: net > 0.1,
  };
}

export function evaluateReturnHeadOos(
  oosSamples: TrainingSample[],
  model: HuberReturnModel
): { maePct: number | null; hitRatePct: number | null } {
  if (oosSamples.length === 0) return { maePct: null, hitRatePct: null };
  let maeSum = 0;
  let dirTot = 0;
  let dirOk = 0;
  for (const s of oosSamples) {
    let pred = model.b;
    for (let j = 0; j < NUM_FEATURES; j++) pred += model.w[j] * s.x[j];
    maeSum += Math.abs(s.realizedReturnPct - pred);
    if (Math.abs(s.realizedReturnPct) >= DIRECTIONAL_HURDLE_PCT) {
      dirTot++;
      if (Math.sign(pred) === Math.sign(s.realizedReturnPct)) dirOk++;
    }
  }
  return {
    maePct: Number((maeSum / oosSamples.length).toFixed(3)),
    hitRatePct: dirTot > 0 ? Number(((dirOk / dirTot) * 100).toFixed(1)) : null,
  };
}
