import crypto from "crypto";
import { CryptoBar } from "../providers/market";

export const SCIENCE_ENGINE_VERSION = "CRYPTO-SCIENCE-1.0";

export type DataQualityFlag = "HIGH" | "MEDIUM" | "LOW" | "INSUFFICIENT";
export type CryptoRegime = "BULL_TREND" | "MEAN_REVERT" | "HIGH_VOL_CRASH" | "ACCUMULATION";

export interface MetricEnvelope<T> {
  value: T;
  window: number;
  sampleSize: number;
  quality: DataQualityFlag;
  asOf: string;
  version: string;
  note: string;
}

export interface HurstResult {
  hurst: number;
  ciLow: number;
  ciHigh: number;
  classification: "TRENDING" | "MEAN_REVERTING" | "INDETERMINATE";
}

export interface ShannonResult {
  normalizedEntropy: number; // 0..1
  predictabilityIndex: number; // 1 - Hnorm (strictly descriptive, NOT a win probability)
  binProbabilities: number[];
}

export interface KalmanPoint {
  date: string;
  close: number;
  kalmanPrice: number;
  velocityDailyPct: number;
  innovationZ: number;
}

export interface KalmanResult {
  filteredPrice: number;
  velocityDailyPct: number;
  annualizedDriftPct: number;
  innovationZ: number;
  series: KalmanPoint[];
}

export interface VolatilityGarchResult {
  ewmaAnnualized: number;
  garchAnnualized: number;
  omega: number;
  alpha: number;
  beta: number;
  persistence: number;
  studentTDf: number;
  jumpLambdaDaily: number;
  jumpMeanPct: number;
  jumpVolPct: number;
}

export interface RiskTailResult {
  var95DailyPct: number;
  cvar95DailyPct: number;
  var99DailyPct: number;
  cvar99DailyPct: number;
  exceedances95Count: number;
  expectedExceedances95: number;
  maxDrawdownPct: number;
  currentDrawdownPct: number;
}

export interface KellySizingResult {
  rawKellyPct: number;
  appliedWeightPct: number; // Quarter-Kelly capped at 5% NAV
  maxRiskPerTradePct: number; // Hard 1% portfolio risk cap
  enabled: boolean;
  reason: string;
}

export interface CrossAssetBetaResult {
  benchmark: string;
  alignedDays: number;
  correlation60d: number | null;
  beta60d: number | null;
  correlation120d: number | null;
  beta120d: number | null;
}

export interface RegimeDiagnosis {
  regime: CryptoRegime;
  persistenceBars: number;
  scores: Record<CryptoRegime, number>;
  rationale: string;
}

export interface CryptoScienceSnapshot {
  assetKey: string;
  symbol: string;
  asOf: string;
  currentPrice: number;
  sampleSize: number;
  inputBarsSha256: string;
  engineVersion: string;
  hurst: MetricEnvelope<HurstResult>;
  shannon: MetricEnvelope<ShannonResult>;
  kalman: MetricEnvelope<KalmanResult>;
  volatility: MetricEnvelope<VolatilityGarchResult>;
  tailRisk: MetricEnvelope<RiskTailResult>;
  kelly: MetricEnvelope<KellySizingResult>;
  betaVsBtc: CrossAssetBetaResult | null;
  betaVsSp500: CrossAssetBetaResult | null;
  regime: MetricEnvelope<RegimeDiagnosis>;
  scientificDisclaimer: string;
}

export interface NewsShockInput {
  direction: "POSITIVE" | "NEGATIVE" | "NEUTRAL";
  magnitude0To1: number; // clamped [0, 1]
  confidence0To1: number; // clamped [0, 1]
  ttlHours: number; // explicit decay horizon (e.g. 24..168h)
}

export interface MonteCarloFanPoint {
  day: number;
  dateLabel: string;
  p05: number;
  p25: number;
  p50: number;
  p75: number;
  p95: number;
}

export interface MonteCarloReport {
  assetKey: string;
  symbol: string;
  seed: number;
  paths: number;
  horizonDays: number;
  modelUsed: "STUDENT_T_JUMP_DIFFUSION";
  regimeConditioning: CryptoRegime;
  newsShockApplied: NewsShockInput;
  startPrice: number;
  medianTerminalPrice: number;
  medianReturnPct: number;
  probLossPct: number;
  probDrawdown30Pct: number;
  probRuin70Pct: number;
  expectedShortfall95Pct: number;
  fanChart: MonteCarloFanPoint[];
  manifestHash: string;
  disclaimer: string;
}

/** Deterministic Mulberry32 PRNG */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleStandardNormal(rng: () => number): number {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/** Marsaglia-Tsang Gamma(shape, 1) sampler for Student-t */
function sampleGamma(shape: number, rng: () => number): number {
  if (shape < 1) {
    return sampleGamma(shape + 1, rng) * Math.pow(Math.max(1e-12, rng()), 1 / shape);
  }
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    const x = sampleStandardNormal(rng);
    const v = Math.pow(1 + c * x, 3);
    if (v <= 0) continue;
    const u = rng();
    if (u < 1 - 0.0331 * Math.pow(x, 4)) return d * v;
    if (Math.log(Math.max(1e-12, u)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Standardized Student-t (variance = 1) for df > 2 */
function sampleUnitStudentT(df: number, rng: () => number): number {
  const z = sampleStandardNormal(rng);
  const chi2 = 2 * sampleGamma(df / 2, rng);
  const t = z / Math.sqrt(chi2 / df);
  const scale = Math.sqrt((df - 2) / df);
  return t * scale;
}

export function computeLogReturns(closes: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      out.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  return out;
}

function mean(arr: number[]): number {
  if (!arr.length) return 0;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr: number[], m?: number): number {
  if (arr.length < 2) return 0;
  const mu = m ?? mean(arr);
  const v = arr.reduce((acc, x) => acc + (x - mu) * (x - mu), 0) / (arr.length - 1);
  return Math.sqrt(Math.max(0, v));
}

function quantileSorted(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/**
 * Computes R/S Hurst exponent on log-returns with block sizes 16/32/64/128
 * and deterministic block bootstrap 95% confidence interval.
 */
export function computeHurstRS(logReturns: number[], seed = 42): HurstResult {
  const calcSingle = (rets: number[]): number => {
    const blockSizes = [16, 32, 64, 128].filter((b) => rets.length >= b * 2);
    if (blockSizes.length < 2) return 0.5;
    const xs: number[] = [];
    const ys: number[] = [];

    for (const n of blockSizes) {
      const numBlocks = Math.floor(rets.length / n);
      let sumRS = 0;
      let validBlocks = 0;
      for (let b = 0; b < numBlocks; b++) {
        const slice = rets.slice(b * n, (b + 1) * n);
        const mu = mean(slice);
        let cum = 0;
        let minC = 0;
        let maxC = 0;
        for (const r of slice) {
          cum += r - mu;
          if (cum < minC) minC = cum;
          if (cum > maxC) maxC = cum;
        }
        const R = maxC - minC;
        const S = stdDev(slice, mu);
        if (S > 1e-12 && R > 0) {
          sumRS += R / S;
          validBlocks++;
        }
      }
      if (validBlocks > 0) {
        xs.push(Math.log(n));
        ys.push(Math.log(sumRS / validBlocks));
      }
    }

    if (xs.length < 2) return 0.5;
    const mx = mean(xs);
    const my = mean(ys);
    let num = 0;
    let den = 0;
    for (let i = 0; i < xs.length; i++) {
      num += (xs[i] - mx) * (ys[i] - my);
      den += (xs[i] - mx) * (xs[i] - mx);
    }
    const slope = den > 0 ? num / den : 0.5;
    return Math.max(0.05, Math.min(0.95, slope));
  };

  const hurst = calcSingle(logReturns);
  // Deterministic block bootstrap (60 resamples, adaptive block length preserving long-range dependence)
  const rng = createSeededRng(seed);
  const blockLen = Math.min(64, Math.max(16, Math.floor(logReturns.length / 8)));
  const boot: number[] = [];
  if (logReturns.length >= 64) {
    const numBlocks = Math.ceil(logReturns.length / blockLen);
    for (let iter = 0; iter < 60; iter++) {
      const sample: number[] = [];
      for (let k = 0; k < numBlocks; k++) {
        const start = Math.floor(rng() * Math.max(1, logReturns.length - blockLen));
        for (let j = 0; j < blockLen && sample.length < logReturns.length; j++) {
          sample.push(logReturns[start + j]);
        }
      }
      boot.push(calcSingle(sample));
    }
    boot.sort((a, b) => a - b);
  }

  const ciLow = boot.length ? quantileSorted(boot, 0.025) : Math.max(0.1, hurst - 0.12);
  const ciHigh = boot.length ? quantileSorted(boot, 0.975) : Math.min(0.9, hurst + 0.12);
  const classification: HurstResult["classification"] =
    logReturns.length < 128
      ? "INDETERMINATE"
      : ciLow > 0.55
      ? "TRENDING"
      : ciHigh < 0.45
      ? "MEAN_REVERTING"
      : "INDETERMINATE";

  return {
    hurst: Number(hurst.toFixed(3)),
    ciLow: Number(ciLow.toFixed(3)),
    ciHigh: Number(ciHigh.toFixed(3)),
    classification,
  };
}

/**
 * Normalized Shannon entropy on 5 empirical quantiles (0 = deterministic, 1 = maximal noise).
 */
export function computeShannonEntropy(logReturns: number[]): ShannonResult {
  if (logReturns.length < 20) {
    return { normalizedEntropy: 1, predictabilityIndex: 0, binProbabilities: [0.2, 0.2, 0.2, 0.2, 0.2] };
  }
  const sorted = [...logReturns].sort((a, b) => a - b);
  const edges = [
    quantileSorted(sorted, 0.2),
    quantileSorted(sorted, 0.4),
    quantileSorted(sorted, 0.6),
    quantileSorted(sorted, 0.8),
  ];

  // Use transitions of discretized 5-state symbols (conditional entropy proxy) for genuine structure
  const states = logReturns.map((r) => {
    if (r <= edges[0]) return 0;
    if (r <= edges[1]) return 1;
    if (r <= edges[2]) return 2;
    if (r <= edges[3]) return 3;
    return 4;
  });

  const counts = [0, 0, 0, 0, 0];
  const trans = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0]);
  for (let i = 0; i < states.length; i++) {
    counts[states[i]]++;
    if (i > 0) trans[states[i - 1]][states[i]]++;
  }

  const total = states.length;
  const probs = counts.map((c) => c / total);

  // Conditional Shannon entropy H(S_t | S_{t-1}) / log(5) — captures serial predictability!
  let condH = 0;
  for (let prev = 0; prev < 5; prev++) {
    const rowSum = trans[prev].reduce((a, b) => a + b, 0);
    if (rowSum === 0) continue;
    const pPrev = rowSum / (total - 1);
    let rowH = 0;
    for (let next = 0; next < 5; next++) {
      const pNext = trans[prev][next] / rowSum;
      if (pNext > 0) rowH -= pNext * Math.log(pNext);
    }
    condH += pPrev * rowH;
  }

  const hNorm = Math.max(0, Math.min(1, condH / Math.log(5)));
  return {
    normalizedEntropy: Number(hNorm.toFixed(4)),
    predictabilityIndex: Number((1 - hNorm).toFixed(4)),
    binProbabilities: probs.map((p) => Number(p.toFixed(3))),
  };
}

/**
 * 1D Constant-Velocity Kalman Filter on log(price): state x = [logPrice, velocity].
 * Adaptive bounded R/Q from causal EWMA variance prevents divergence.
 */
export function runKalmanFilter(bars: CryptoBar[]): KalmanResult {
  if (!bars.length) {
    return { filteredPrice: 0, velocityDailyPct: 0, annualizedDriftPct: 0, innovationZ: 0, series: [] };
  }

  let x0 = Math.log(Math.max(1e-12, bars[0].close));
  let x1 = 0; // velocity in log-price per day
  let p00 = 0.05;
  let p01 = 0;
  let p10 = 0;
  let p11 = 0.005;
  let ewmaVar = 0.0016; // ~4% daily vol initial

  const series: KalmanPoint[] = [];

  for (let i = 0; i < bars.length; i++) {
    const z = Math.log(Math.max(1e-12, bars[i].close));
    if (i > 0) {
      const r = z - Math.log(Math.max(1e-12, bars[i - 1].close));
      ewmaVar = 0.94 * ewmaVar + 0.06 * r * r;
    }

    // Bounded observation noise R and process noise Q
    const R = Math.max(1e-5, Math.min(0.04, ewmaVar * 1.4));
    const qPos = Math.max(1e-6, Math.min(0.01, ewmaVar * 0.12));
    const qVel = Math.max(1e-7, Math.min(0.001, ewmaVar * 0.015));

    // Predict: F = [[1, 1], [0, 0.96]] (damped velocity for stability)
    const damp = 0.96;
    const x0Pred = x0 + x1;
    const x1Pred = damp * x1;

    const p00Pred = p00 + p01 + p10 + p11 + qPos;
    const p01Pred = damp * (p01 + p11);
    const p10Pred = damp * (p10 + p11);
    const p11Pred = damp * damp * p11 + qVel;

    // Update: H = [1, 0]
    const innov = z - x0Pred;
    const S = p00Pred + R;
    const k0 = p00Pred / S;
    const k1 = p10Pred / S;

    x0 = x0Pred + k0 * innov;
    x1 = x1Pred + k1 * innov;

    p00 = (1 - k0) * p00Pred;
    p01 = (1 - k0) * p01Pred;
    p10 = p10Pred - k1 * p00Pred;
    p11 = p11Pred - k1 * p01Pred;

    const innovZ = innov / Math.sqrt(Math.max(1e-10, S));
    series.push({
      date: bars[i].openTime,
      close: bars[i].close,
      kalmanPrice: Math.exp(x0),
      velocityDailyPct: Number((x1 * 100).toFixed(3)),
      innovationZ: Number(innovZ.toFixed(3)),
    });
  }

  const last = series[series.length - 1];
  return {
    filteredPrice: last.kalmanPrice,
    velocityDailyPct: last.velocityDailyPct,
    annualizedDriftPct: Number((x1 * 365 * 100).toFixed(1)),
    innovationZ: last.innovationZ,
    series: series.slice(-180),
  };
}

/**
 * Fits EWMA + constrained GARCH(1,1) (omega>0, alpha,beta>=0, alpha+beta<0.995)
 * + Student-t df in [3,30] + Merton jump-diffusion parameters on causal returns.
 */
export function fitVolatilityAndJumpModel(logReturns: number[]): VolatilityGarchResult {
  if (logReturns.length < 30) {
    return {
      ewmaAnnualized: 0.65,
      garchAnnualized: 0.65,
      omega: 0.0001,
      alpha: 0.08,
      beta: 0.88,
      persistence: 0.96,
      studentTDf: 5,
      jumpLambdaDaily: 0.02,
      jumpMeanPct: -1.5,
      jumpVolPct: 4.5,
    };
  }

  const mu = mean(logReturns);
  const eps = logReturns.map((r) => r - mu);
  const sampleVar = Math.max(1e-7, eps.reduce((a, e) => a + e * e, 0) / eps.length);

  // EWMA (lambda = 0.94)
  let ewmaVar = sampleVar;
  for (const e of eps) {
    ewmaVar = 0.94 * ewmaVar + 0.06 * e * e;
  }

  // Deterministic Quasi-MLE grid for GARCH(1,1): alpha in [0.04..0.18], beta in [0.74..0.93]
  let bestLl = -Infinity;
  let bestAlpha = 0.08;
  let bestBeta = 0.88;
  let bestOmega = sampleVar * (1 - bestAlpha - bestBeta);
  let bestLastVar = ewmaVar;

  const alphas = [0.04, 0.07, 0.1, 0.14, 0.18];
  const betas = [0.75, 0.82, 0.87, 0.91, 0.93];

  for (const a of alphas) {
    for (const b of betas) {
      if (a + b >= 0.995) continue;
      const w = Math.max(1e-9, sampleVar * (1 - a - b));
      let h = sampleVar;
      let ll = 0;
      for (let i = 1; i < eps.length; i++) {
        h = Math.max(1e-9, w + a * eps[i - 1] * eps[i - 1] + b * h);
        ll += -0.5 * (Math.log(h) + (eps[i] * eps[i]) / h);
      }
      if (ll > bestLl) {
        bestLl = ll;
        bestAlpha = a;
        bestBeta = b;
        bestOmega = w;
        bestLastVar = h;
      }
    }
  }

  // Merton jump estimation on |z| > 3.0 residuals, and Student-t df on non-jump body (avoids double-counting tail jumps)
  const std = Math.sqrt(sampleVar);
  const jumps = eps.filter((e) => Math.abs(e) > 3.0 * std);
  const body = eps.filter((e) => Math.abs(e) <= 3.0 * std);
  const bodyStd = body.length >= 20 ? Math.max(1e-6, stdDev(body, 0)) : std;
  const kurtSrc = body.length >= 20 ? body : eps;
  const kurt = kurtSrc.reduce((acc, e) => acc + Math.pow(e / bodyStd, 4), 0) / kurtSrc.length;
  const excessKurt = Math.max(0.2, kurt - 3);
  const estDf = Math.max(3, Math.min(30, Math.round(4 + 6 / excessKurt)));

  const jumpLambda = Math.min(0.12, Math.max(0.005, jumps.length / eps.length));
  const jumpMean = jumps.length >= 2 ? mean(jumps) : -0.015;
  const jumpVol = jumps.length >= 3 ? Math.max(0.02, stdDev(jumps, jumpMean)) : Math.max(0.03, std * 2.2);

  return {
    ewmaAnnualized: Number((Math.sqrt(ewmaVar * 365)).toFixed(4)),
    garchAnnualized: Number((Math.sqrt(bestLastVar * 365)).toFixed(4)),
    omega: Number(bestOmega.toExponential(3)),
    alpha: bestAlpha,
    beta: bestBeta,
    persistence: Number((bestAlpha + bestBeta).toFixed(3)),
    studentTDf: estDf,
    jumpLambdaDaily: Number(jumpLambda.toFixed(4)),
    jumpMeanPct: Number((jumpMean * 100).toFixed(2)),
    jumpVolPct: Number((jumpVol * 100).toFixed(2)),
  };
}

/**
 * Historical VaR 95%/99% + CVaR (Expected Shortfall) + exceedance coverage check.
 */
export function computeTailRisk(bars: CryptoBar[], logReturns: number[]): RiskTailResult {
  if (logReturns.length < 20 || !bars.length) {
    return {
      var95DailyPct: 0,
      cvar95DailyPct: 0,
      var99DailyPct: 0,
      cvar99DailyPct: 0,
      exceedances95Count: 0,
      expectedExceedances95: 0,
      maxDrawdownPct: 0,
      currentDrawdownPct: 0,
    };
  }
  const simpleRets = logReturns.map((r) => Math.exp(r) - 1).sort((a, b) => a - b);
  const q05 = quantileSorted(simpleRets, 0.05);
  const q01 = quantileSorted(simpleRets, 0.01);
  const tail95 = simpleRets.filter((r) => r <= q05);
  const tail99 = simpleRets.filter((r) => r <= q01);

  let peak = bars[0].close;
  let maxDd = 0;
  for (const b of bars) {
    if (b.close > peak) peak = b.close;
    const dd = (b.close - peak) / peak;
    if (dd < maxDd) maxDd = dd;
  }
  const currentDd = (bars[bars.length - 1].close - peak) / peak;

  return {
    var95DailyPct: Number((q05 * 100).toFixed(2)),
    cvar95DailyPct: Number(((tail95.length ? mean(tail95) : q05) * 100).toFixed(2)),
    var99DailyPct: Number((q01 * 100).toFixed(2)),
    cvar99DailyPct: Number(((tail99.length ? mean(tail99) : q01) * 100).toFixed(2)),
    exceedances95Count: tail95.length,
    expectedExceedances95: Number((simpleRets.length * 0.05).toFixed(1)),
    maxDrawdownPct: Number((maxDd * 100).toFixed(2)),
    currentDrawdownPct: Number((currentDd * 100).toFixed(2)),
  };
}

/**
 * Capped Quarter-Kelly sizing (Codex Verrou 6):
 * f_applied = min(0.25 * max(0, f*), 5% NAV), disabled if n < 120 or edge <= 0.
 */
export function computeCappedQuarterKelly(logReturns: number[]): KellySizingResult {
  const maxRiskPerTradePct = 1.0;
  if (logReturns.length < 120) {
    return {
      rawKellyPct: 0,
      appliedWeightPct: 0,
      maxRiskPerTradePct,
      enabled: false,
      reason: `Échantillon insuffisant (${logReturns.length}/120 jours) : Kelly désactivé par sécurité.`,
    };
  }
  const mu = mean(logReturns);
  const variance = Math.pow(stdDev(logReturns, mu), 2);
  if (variance <= 1e-10 || mu <= 0) {
    return {
      rawKellyPct: 0,
      appliedWeightPct: 0,
      maxRiskPerTradePct,
      enabled: false,
      reason: "Espérance historique non positive : Kelly = 0 % (abstention anti-ruine).",
    };
  }
  const fStar = mu / variance; // Continuous Kelly fraction
  const quarterKelly = Math.max(0, 0.25 * fStar);
  const capped = Math.min(0.05, quarterKelly); // Hard 5% NAV cap per crypto asset

  return {
    rawKellyPct: Number((Math.min(2, fStar) * 100).toFixed(2)),
    appliedWeightPct: Number((capped * 100).toFixed(2)),
    maxRiskPerTradePct,
    enabled: true,
    reason: `Quarter-Kelly plafonné à 5,0 % de la NAV max par actif (risque max 1,0 % par trade).`,
  };
}

/**
 * Exact UTC-date-aligned Beta & Correlation without forward-fill.
 */
export function computeCrossAssetBeta(
  assetBars: CryptoBar[],
  benchBars: CryptoBar[],
  benchmarkLabel: string
): CrossAssetBetaResult | null {
  if (assetBars.length < 30 || benchBars.length < 30) return null;
  const benchMap = new Map(benchBars.map((b) => [b.openTime, b.close]));
  const aligned: Array<{ date: string; a: number; b: number }> = [];
  for (const ab of assetBars) {
    const bc = benchMap.get(ab.openTime);
    if (bc && bc > 0 && ab.close > 0) {
      aligned.push({ date: ab.openTime, a: ab.close, b: bc });
    }
  }
  if (aligned.length < 25) return null;

  const aRets: number[] = [];
  const bRets: number[] = [];
  for (let i = 1; i < aligned.length; i++) {
    const tPrev = Date.parse(aligned[i - 1].date);
    const tCur = Date.parse(aligned[i].date);
    const gapDays =
      Number.isFinite(tPrev) && Number.isFinite(tCur) ? Math.round((tCur - tPrev) / 86_400_000) : 1;
    if (gapDays <= 0 || gapDays > 7) continue;
    const invSqrtDt = 1 / Math.sqrt(gapDays);
    aRets.push(Math.log(aligned[i].a / aligned[i - 1].a) * invSqrtDt);
    bRets.push(Math.log(aligned[i].b / aligned[i - 1].b) * invSqrtDt);
  }

  const calcWindow = (win: number) => {
    if (aRets.length < win) return { corr: null, beta: null };
    const ra = aRets.slice(-win);
    const rb = bRets.slice(-win);
    const ma = mean(ra);
    const mb = mean(rb);
    let cov = 0;
    let varA = 0;
    let varB = 0;
    for (let i = 0; i < win; i++) {
      cov += (ra[i] - ma) * (rb[i] - mb);
      varA += (ra[i] - ma) * (ra[i] - ma);
      varB += (rb[i] - mb) * (rb[i] - mb);
    }
    const corr = varA > 0 && varB > 0 ? cov / Math.sqrt(varA * varB) : 0;
    const beta = varB > 0 ? cov / varB : 0;
    return { corr: Number(corr.toFixed(3)), beta: Number(beta.toFixed(3)) };
  };

  const w60 = calcWindow(60);
  const w120 = calcWindow(120);
  return {
    benchmark: benchmarkLabel,
    alignedDays: aligned.length,
    correlation60d: w60.corr,
    beta60d: w60.beta,
    correlation120d: w120.corr,
    beta120d: w120.beta,
  };
}

/**
 * Explainable 4-state regime classifier with true EMA50 and persistence tracking.
 */
export function diagnoseCryptoRegime(
  bars: CryptoBar[],
  hurst: HurstResult,
  shannon: ShannonResult,
  kalman: KalmanResult,
  vol: VolatilityGarchResult,
  tail: RiskTailResult
): RegimeDiagnosis {
  const closes = bars.map((b) => b.close);
  const lastClose = closes[closes.length - 1] ?? 1;
  let ema50 = closes[0] ?? lastClose;
  const k50 = 2 / 51;
  for (let i = 1; i < closes.length; i++) {
    ema50 = closes[i] * k50 + ema50 * (1 - k50);
  }
  const ratioEma = lastClose / Math.max(1e-12, ema50);

  // Compute transparent 0..100 regime affinity scores
  const crashScore = Math.min(
    100,
    Math.round(
      (tail.currentDrawdownPct <= -25 ? 45 : tail.currentDrawdownPct <= -15 ? 25 : 5) +
        (vol.garchAnnualized >= 0.9 ? 40 : vol.garchAnnualized >= 0.7 ? 25 : 5) +
        (kalman.velocityDailyPct < -0.25 ? 15 : 0)
    )
  );
  const bullScore = Math.min(
    100,
    Math.round(
      (kalman.velocityDailyPct > 0.08 ? 35 : kalman.velocityDailyPct > 0 ? 18 : 0) +
        (ratioEma > 1.02 ? 30 : ratioEma > 1.0 ? 15 : 0) +
        (hurst.hurst >= 0.54 ? 25 : 10) +
        (tail.currentDrawdownPct > -15 ? 10 : 0)
    )
  );
  const meanRevScore = Math.min(
    100,
    Math.round(
      (hurst.hurst < 0.48 ? 40 : hurst.hurst < 0.52 ? 20 : 5) +
        (Math.abs(kalman.innovationZ) > 1.3 ? 35 : 15) +
        (shannon.normalizedEntropy < 0.96 ? 20 : 5)
    )
  );
  const accumScore = Math.min(
    100,
    Math.round(
      (vol.garchAnnualized < 0.55 ? 40 : vol.garchAnnualized < 0.75 ? 20 : 5) +
        (Math.abs(kalman.velocityDailyPct) <= 0.12 ? 35 : 10) +
        (Math.abs(ratioEma - 1) <= 0.06 ? 25 : 10)
    )
  );

  const scores: Record<CryptoRegime, number> = {
    BULL_TREND: bullScore,
    MEAN_REVERT: meanRevScore,
    HIGH_VOL_CRASH: crashScore,
    ACCUMULATION: accumScore,
  };

  let regime: CryptoRegime = "ACCUMULATION";
  let bestVal = -1;
  (Object.keys(scores) as CryptoRegime[]).forEach((k) => {
    if (scores[k] > bestVal) {
      bestVal = scores[k];
      regime = k;
    }
  });

  // 3-bar persistence check on recent Kalman velocity sign
  const recentVel = kalman.series.slice(-5).map((p) => p.velocityDailyPct);
  let persistence = 1;
  if (recentVel.length >= 3) {
    const sign = Math.sign(recentVel[recentVel.length - 1]);
    for (let i = recentVel.length - 2; i >= 0; i--) {
      if (Math.sign(recentVel[i]) === sign) persistence++;
      else break;
    }
  }

  const labels: Record<CryptoRegime, string> = {
    BULL_TREND: `Tendance haussière (pente Kalman ${kalman.velocityDailyPct >= 0 ? "+" : ""}${kalman.velocityDailyPct}%/j, Hurst ${hurst.hurst}, prix/EMA50 ${ratioEma.toFixed(2)}).`,
    MEAN_REVERT: `Régime oscillant / retour à la moyenne (Hurst ${hurst.hurst}, innovation Kalman Z=${kalman.innovationZ}).`,
    HIGH_VOL_CRASH: `Stress / Haute Volatilité (GARCH ${(vol.garchAnnualized * 100).toFixed(0)} %, drawdown actuel ${tail.currentDrawdownPct} %). Réduction de risque recommandée.`,
    ACCUMULATION: `Compression / Accumulation (volatilité maîtrisée ${(vol.garchAnnualized * 100).toFixed(0)} %, pente faible ${kalman.velocityDailyPct}%/j).`,
  };

  return {
    regime,
    persistenceBars: persistence,
    scores,
    rationale: labels[regime],
  };
}

/**
 * Computes full Maths & Sciences snapshot for any crypto asset.
 */
export function computeCryptoScienceSnapshot(params: {
  assetKey: string;
  symbol: string;
  bars: CryptoBar[];
  btcBars?: CryptoBar[];
  sp500Bars?: CryptoBar[];
}): CryptoScienceSnapshot {
  const { assetKey, symbol, bars } = params;
  const asOf = bars[bars.length - 1]?.openTime ?? new Date().toISOString().slice(0, 10);
  const currentPrice = bars[bars.length - 1]?.close ?? 0;
  const closes = bars.map((b) => b.close);
  const logRets = computeLogReturns(closes);
  const n = logRets.length;
  const quality: DataQualityFlag = n >= 512 ? "HIGH" : n >= 180 ? "MEDIUM" : n >= 60 ? "LOW" : "INSUFFICIENT";

  const hurstVal = computeHurstRS(logRets);
  const shannonVal = computeShannonEntropy(logRets);
  const kalmanVal = runKalmanFilter(bars);
  const volVal = fitVolatilityAndJumpModel(logRets);
  const tailVal = computeTailRisk(bars, logRets);
  const kellyVal = computeCappedQuarterKelly(logRets);
  const regimeVal = diagnoseCryptoRegime(bars, hurstVal, shannonVal, kalmanVal, volVal, tailVal);

  const betaVsBtc =
    params.btcBars && symbol !== "BTC" ? computeCrossAssetBeta(bars, params.btcBars, "BTC") : null;
  const betaVsSp500 = params.sp500Bars ? computeCrossAssetBeta(bars, params.sp500Bars, "S&P 500") : null;
  const inputBarsSha256 = crypto
    .createHash("sha256")
    .update(bars.map((b) => `${b.openTime}:${b.open}:${b.high}:${b.low}:${b.close}:${b.volume}`).join("|"))
    .digest("hex");

  return {
    assetKey,
    symbol,
    asOf,
    currentPrice,
    sampleSize: n,
    inputBarsSha256,
    engineVersion: SCIENCE_ENGINE_VERSION,
    hurst: {
      value: hurstVal,
      window: n,
      sampleSize: n,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "H > 0,55 (IC) = persistance/tendance ; H < 0,45 (IC) = retour à la moyenne ; sinon indéterminé.",
    },
    shannon: {
      value: shannonVal,
      window: n,
      sampleSize: n,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "Mesure descriptive d'entropie conditionnelle (1 - Hnorm) : ne représente JAMAIS une probabilité de gain.",
    },
    kalman: {
      value: kalmanVal,
      window: Math.min(180, bars.length),
      sampleSize: bars.length,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "Filtre de Kalman 1D [logPrix, vitesse] avec bruit adaptatif EWMA borné.",
    },
    volatility: {
      value: volVal,
      window: n,
      sampleSize: n,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "Volatilité EWMA + GARCH(1,1) contraint + queues épaisses Student-t + sauts de Merton.",
    },
    tailRisk: {
      value: tailVal,
      window: n,
      sampleSize: n,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "VaR & Expected Shortfall (CVaR) journaliers historiques avec comptage des dépassements 95 %.",
    },
    kelly: {
      value: kellyVal,
      window: n,
      sampleSize: n,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "Quarter-Kelly anti-ruine plafonné à 5 % NAV / 1 % risque par trade.",
    },
    betaVsBtc,
    betaVsSp500,
    regime: {
      value: regimeVal,
      window: n,
      sampleSize: n,
      quality,
      asOf,
      version: SCIENCE_ENGINE_VERSION,
      note: "Classification multi-états explicable avec persistance de pente Kalman.",
    },
    scientificDisclaimer:
      "Simulation scientifique & éducative uniquement. Aucun modèle mathématique ne garantit un rendement futur sur les cryptomonnaies.",
  };
}

/**
 * Deterministic Seeded Monte Carlo (Student-t + Merton Jump-Diffusion)
 * conditioned by detected regime and bounded news shock with explicit TTL decay.
 */
export function runCryptoMonteCarlo(params: {
  snapshot: CryptoScienceSnapshot;
  horizonDays: number;
  paths?: number;
  seed?: number;
  newsShock?: NewsShockInput;
}): MonteCarloReport {
  const { snapshot } = params;
  const horizonDays = Math.max(5, Math.min(180, Math.round(params.horizonDays)));
  const paths = Math.max(200, Math.min(1000, Math.round(params.paths ?? 600)));
  const seed = params.seed ?? 20261211;
  const rng = createSeededRng(seed);

  const shock: NewsShockInput = {
    direction: params.newsShock?.direction ?? "NEUTRAL",
    magnitude0To1: Math.max(0, Math.min(1, params.newsShock?.magnitude0To1 ?? 0)),
    confidence0To1: Math.max(0, Math.min(1, params.newsShock?.confidence0To1 ?? 0)),
    ttlHours: Math.max(12, Math.min(240, params.newsShock?.ttlHours ?? 72)),
  };

  const vol = snapshot.volatility.value;
  const regime = snapshot.regime.value.regime;
  const startPrice = Math.max(1e-8, snapshot.currentPrice);

  // Regime conditioning multipliers (bounded & transparent)
  const volMult = regime === "HIGH_VOL_CRASH" ? 1.25 : regime === "ACCUMULATION" ? 0.88 : 1.0;
  const dailyVol = (vol.garchAnnualized / Math.sqrt(365)) * volMult;
  // Conservative damped drift (never extrapolates wild bubbles linearly)
  const rawDailyDrift = (snapshot.kalman.value.velocityDailyPct / 100) * 0.35;
  const baseDailyDrift = Math.max(-0.008, Math.min(0.006, rawDailyDrift));

  // Bounded news shock: max +/- 1.8% daily drift decay over ttlDays + vol boost up to +25%
  const ttlDays = shock.ttlHours / 24;
  const shockSign = shock.direction === "POSITIVE" ? 1 : shock.direction === "NEGATIVE" ? -1 : 0;
  const shockStrength = shock.magnitude0To1 * shock.confidence0To1;
  const maxShockDailyDrift = shockSign * shockStrength * 0.015;
  const shockVolBoost = 1 + shockStrength * 0.25;

  const df = Math.max(3, vol.studentTDf);
  const jumpLambda = Math.min(0.12, vol.jumpLambdaDaily * (regime === "HIGH_VOL_CRASH" ? 1.4 : 1.0));
  const jumpMu = vol.jumpMeanPct / 100;
  const jumpSig = vol.jumpVolPct / 100;
  // Martingale drift compensation for compound Poisson Merton jumps: lambda * (E[e^J] - 1)
  const jumpDriftComp = jumpLambda * (Math.exp(jumpMu + 0.5 * jumpSig * jumpSig) - 1);
  // GARCH(1,1) path parameters
  const gAlpha = Math.max(0.01, Math.min(0.25, vol.alpha));
  const gBeta = Math.max(0.5, Math.min(0.95, vol.beta));
  const baseDailyVar = Math.max(1e-6, dailyVol * dailyVol);
  const gOmega = Math.max(1e-8, baseDailyVar * Math.max(0.01, 1 - gAlpha - gBeta));

  // Store prices per day across all paths: dayPrices[d][p]
  const dayPrices: number[][] = Array.from({ length: horizonDays + 1 }, () => new Array(paths));
  let dd30Count = 0;
  let ruin70Count = 0;
  const terminalReturns: number[] = [];

  for (let p = 0; p < paths; p++) {
    let price = startPrice;
    let peak = startPrice;
    let maxDd = 0;
    let hVar = baseDailyVar;
    dayPrices[0][p] = price;

    for (let d = 1; d <= horizonDays; d++) {
      const decay = Math.exp(-(d - 1) / Math.max(1, ttlDays));
      const drift = baseDailyDrift + maxShockDailyDrift * decay - jumpDriftComp;
      const sigma = Math.sqrt(hVar) * (1 + (shockVolBoost - 1) * decay);
      const eps = sampleUnitStudentT(df, rng);
      const diffShock = sigma * eps;

      // Merton compound Poisson jump (0 or 1 jump per day approximation)
      let jump = 0;
      if (rng() < jumpLambda) {
        jump = jumpMu + jumpSig * sampleStandardNormal(rng);
      }

      const logRet = Math.max(-0.55, Math.min(0.55, drift - 0.5 * sigma * sigma + diffShock + jump));
      price = Math.max(startPrice * 0.01, price * Math.exp(logRet));
      // Evolve GARCH(1,1) conditional variance for next day (bounded to avoid numerical blowup)
      const innovationSq = Math.min(baseDailyVar * 16, diffShock * diffShock);
      hVar = Math.max(baseDailyVar * 0.25, Math.min(baseDailyVar * 6, gOmega + gAlpha * innovationSq + gBeta * hVar));

      if (price > peak) peak = price;
      const dd = (price - peak) / peak;
      if (dd < maxDd) maxDd = dd;
      dayPrices[d][p] = price;
    }

    if (maxDd <= -0.3) dd30Count++;
    if (maxDd <= -0.7) ruin70Count++;
    terminalReturns.push((price - startPrice) / startPrice);
  }

  const fanChart: MonteCarloFanPoint[] = [];
  const baseDate = new Date(snapshot.asOf + "T00:00:00Z");
  for (let d = 0; d <= horizonDays; d++) {
    const col = dayPrices[d].sort((a, b) => a - b);
    const dt = new Date(baseDate.getTime() + d * 86400000).toISOString().slice(0, 10);
    fanChart.push({
      day: d,
      dateLabel: dt,
      p05: Number(quantileSorted(col, 0.05).toPrecision(6)),
      p25: Number(quantileSorted(col, 0.25).toPrecision(6)),
      p50: Number(quantileSorted(col, 0.5).toPrecision(6)),
      p75: Number(quantileSorted(col, 0.75).toPrecision(6)),
      p95: Number(quantileSorted(col, 0.95).toPrecision(6)),
    });
  }

  terminalReturns.sort((a, b) => a - b);
  const lossCount = terminalReturns.filter((r) => r < 0).length;
  const tail05 = terminalReturns.slice(0, Math.max(1, Math.floor(paths * 0.05)));
  const es95 = mean(tail05);
  const medTerm = fanChart[fanChart.length - 1].p50;

  const manifestHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        assetKey: snapshot.assetKey,
        asOf: snapshot.asOf,
        inputBarsSha256: snapshot.inputBarsSha256,
        engineVersion: SCIENCE_ENGINE_VERSION,
        seed,
        paths,
        horizonDays,
        regime,
        shock,
      })
    )
    .digest("hex");

  return {
    assetKey: snapshot.assetKey,
    symbol: snapshot.symbol,
    seed,
    paths,
    horizonDays,
    modelUsed: "STUDENT_T_JUMP_DIFFUSION",
    regimeConditioning: regime,
    newsShockApplied: shock,
    startPrice,
    medianTerminalPrice: medTerm,
    medianReturnPct: Number((((medTerm - startPrice) / startPrice) * 100).toFixed(2)),
    probLossPct: Number(((lossCount / paths) * 100).toFixed(1)),
    probDrawdown30Pct: Number(((dd30Count / paths) * 100).toFixed(1)),
    probRuin70Pct: Number(((ruin70Count / paths) * 100).toFixed(1)),
    expectedShortfall95Pct: Number((es95 * 100).toFixed(2)),
    fanChart,
    manifestHash,
    disclaimer:
      "Simulation Monte Carlo stochastique reproductible (Student-t + Sauts de Merton). Le scénario médian P50 n'est JAMAIS une prévision certaine.",
  };
}
