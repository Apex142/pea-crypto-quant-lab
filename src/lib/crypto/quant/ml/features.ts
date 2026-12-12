import {
  CLASS_FLAT,
  CLASS_LONG,
  CLASS_SHORT,
  DIRECTIONAL_HURDLE_PCT,
  MlFeatureVector,
  MlTriClassProbs,
  NUM_CLASSES,
  NUM_FEATURES,
} from "./types";

// Empirically grounded Bayesian priors for [LONG, FLAT, SHORT] across 17 canonical + V2 features
export const PRIOR_W: [number[], number[], number[]] = [
  [0.35, 0.05, 0.55, -0.5, 0.45, 0.35, 0.1, 0.3, -0.35, 0.2, 0.35, 0.3, 0.15, 0.1, 0.3, 0.25, 0.25],
  [-0.25, -0.2, -0.35, -0.35, 0.0, 0.0, 0.0, 0.0, 0.0, -0.15, 0.0, 0.0, -0.15, 0.0, 0.0, 0.0, 0.0],
  [0.3, 0.1, -0.5, 0.55, -0.45, -0.35, -0.15, -0.3, 0.25, 0.1, -0.35, -0.3, 0.1, -0.1, -0.3, -0.25, -0.25],
];

export const PRIOR_B: [number, number, number] = [-0.15, 0.25, -0.15];

export function safeNum(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

export function clip(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Robust winsorized feature vectorization (17 features, strictly finite, bounded in ~[-2, +2]).
 * 100% backward compatible with V1 Neon JSON rows (V2 fields default cleanly to 0 or derived interaction).
 */
export function vectorizeFeatures(f: MlFeatureVector): number[] {
  const rvol = clip(safeNum(f.rvol1h, 1.0), 0, 5) / 2 - 0.5;
  const atr = clip(safeNum(f.atr4hPct, 3.0), 0, 15) / 5 - 0.6;
  const brkUp = safeNum(f.breakout4h, 0) >= 0.5 ? 1 : -0.35;
  const brkDn = safeNum(f.breakdown4h, 0) >= 0.5 ? 1 : -0.35;
  const ema50 = safeNum(f.aboveEma50_4h, 0.5) >= 0.5 ? 1 : -1;
  const vwap = f.aboveVwap15m === undefined ? 0 : safeNum(f.aboveVwap15m, 0.5) >= 0.5 ? 1 : -1;
  const rsi = (clip(safeNum(f.rsi15m, 50), 0, 100) - 50) / 25;
  const ob = clip(safeNum(f.orderbookImbalance, 0), -1, 1);
  const fundingKnown = f.fundingKnown === undefined ? (f.fundingPct !== 0 ? 1 : 0) : safeNum(f.fundingKnown, 0);
  const funding = fundingKnown > 0 ? clip(safeNum(f.fundingPct, 0), -0.15, 0.15) * 10 : 0;
  const disp = clip(safeNum(f.dispersionPct, 3.0), 0, 15) / 5 - 0.6;
  const btc = clip(safeNum(f.btc24hPct, 0), -10, 10) / 5;
  const kalman = clip(safeNum(f.kalmanVelPct, 0), -5, 5) / 2;
  const hurst = (clip(safeNum(f.hurst, 0.5), 0.1, 0.9) - 0.5) * 4;
  const fg = (clip(safeNum(f.fearGreed, 50), 0, 100) - 50) / 30;
  // V2 alpha & microstructure features (fully backward compatible with V1 rows)
  const relBtc = f.relStrengthBtcPct === undefined ? 0 : clip(safeNum(f.relStrengthBtcPct, 0), -12, 12) / 4;
  const takerFlow = f.takerBuyPressure === undefined ? 0 : clip(safeNum(f.takerBuyPressure, 0), -1, 1);
  const derivedInter = clip(((ema50 + vwap) / 2) * btc, -2, 2);
  const inter =
    f.trendRegimeInteraction === undefined ? derivedInter : clip(safeNum(f.trendRegimeInteraction, derivedInter), -2, 2);

  return [rvol, atr, brkUp, brkDn, ema50, vwap, rsi, ob, funding, disp, btc, kalman, hurst, fg, relBtc, takerFlow, inter];
}

export function softmax3(logits: [number, number, number]): [number, number, number] {
  const m = Math.max(logits[0], logits[1], logits[2]);
  const e0 = Math.exp(clip(logits[0] - m, -30, 0));
  const e1 = Math.exp(clip(logits[1] - m, -30, 0));
  const e2 = Math.exp(clip(logits[2] - m, -30, 0));
  const s = e0 + e1 + e2 || 1;
  return [e0 / s, e1 / s, e2 / s];
}

export function computeNormalizedEntropy(pLong: number, pFlat: number, pShort: number): number {
  const raw =
    -(
      pLong * Math.log(Math.max(1e-9, pLong)) +
      pFlat * Math.log(Math.max(1e-9, pFlat)) +
      pShort * Math.log(Math.max(1e-9, pShort))
    ) / Math.log(3);
  return Number(clip(raw, 0, 1).toFixed(4));
}

export function predictWithParams(
  x: number[],
  W: [number[], number[], number[]],
  B: [number, number, number],
  temperature = 1.0
): MlTriClassProbs {
  const invT = 1 / Math.max(0.5, Math.min(4.0, temperature));
  const logits: [number, number, number] = [B[0] * invT, B[1] * invT, B[2] * invT];
  for (let c = 0; c < NUM_CLASSES; c++) {
    let z = B[c];
    for (let j = 0; j < NUM_FEATURES; j++) {
      z += W[c][j] * x[j];
    }
    logits[c] = z * invT;
  }
  const [pLong, pFlat, pShort] = softmax3(logits);
  return {
    pLong: Number(pLong.toFixed(4)),
    pFlat: Number(pFlat.toFixed(4)),
    pShort: Number(pShort.toFixed(4)),
    edgeLong: Number((pLong - pShort).toFixed(4)),
    edgeShort: Number((pShort - pLong).toFixed(4)),
    entropy: computeNormalizedEntropy(pLong, pFlat, pShort),
  };
}

/**
 * Pure causal 3-class market direction label net of round-trip fees & slippage (~0.35%).
 */
export function computeDirectionalClass(realizedReturnPct: number): 0 | 1 | 2 {
  if (realizedReturnPct >= DIRECTIONAL_HURDLE_PCT) return CLASS_LONG;
  if (realizedReturnPct <= -DIRECTIONAL_HURDLE_PCT) return CLASS_SHORT;
  return CLASS_FLAT;
}
