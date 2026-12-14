import crypto from "crypto";
import { CryptoBar } from "../providers/market";
import { SCIENCE_ENGINE_VERSION } from "../quant/science-engine";

export type CryptoStrategyId =
  | "BUY_AND_HOLD"
  | "TREND_KALMAN_EMA"
  | "MEAN_REVERSION_ZSCORE_RSI"
  | "QUANT_SCIENCE_MULTIFACTOR"
  | "QUANT_SCIENCE_REGIME_NEWS";

export interface PointInTimeNewsSignal {
  availableDate: string; // YYYY-MM-DD (strictly available_at, NEVER future)
  sentimentScore: number; // -1..+1
  isStructuralShock: boolean;
}

export interface StrategyArenaMetrics {
  id: CryptoStrategyId;
  name: string;
  description: string;
  initialCapitalUsd: number;
  finalCapitalUsd: number;
  totalReturnPct: number;
  cagrPct: number;
  sharpe365: number;
  sharpeCiLow: number;
  sharpeCiHigh: number;
  deflatedSharpeProbPct: number; // Multi-test corrected (N=5 trials, Bailey & Lopez de Prado)
  oosHoldoutSharpe365: number; // Untouched final 30% holdout window
  oosHoldoutReturnPct: number;
  sortino365: number;
  calmar: number;
  maxDrawdownPct: number;
  winRatePct: number;
  profitFactor: number;
  expectancyUsd: number;
  tradesCount: number;
  turnoverRatio: number;
  totalFeesAndSlippageUsd: number;
  equityCurve: Array<{ date: string; valueUsd: number; drawdownPct: number }>;
}

export interface WalkForwardArenaReport {
  assetKey: string;
  symbol: string;
  periodStart: string;
  periodEnd: string;
  totalBars: number;
  warmupBars: number;
  testBars: number;
  feeBps: number;
  halfSpreadBps: number;
  newsArchiveStartDate: string | null;
  newsSignalsUsed: number;
  strategies: StrategyArenaMetrics[];
  bestStrategyBySharpe: CryptoStrategyId;
  beatsBuyAndHoldCount: number;
  manifestHash: string;
  causalityAudit: {
    signalCloseToNextOpenEnforced: boolean;
    spotOnlyNoLeverage: boolean;
    adverseIntraBarOrderEnforced: boolean;
    pointInTimeNewsOnly: boolean;
  };
  disclaimer: string;
}

interface SimConfig {
  initialCapitalUsd: number;
  feeBps: number; // e.g. 10 bps
  halfSpreadBps: number; // e.g. 5 bps
  stopLossPct: number; // e.g. 0.08 (8%)
  takeProfitPct: number; // e.g. 0.18 (18%)
}

/**
 * Computes realistic dynamic slippage:
 * slippage = halfSpread + k * dailyVol * sqrt(notional / ADV)
 */
export function computeRealisticSlippageBps(params: {
  halfSpreadBps: number;
  dailyVol: number;
  notionalUsd: number;
  advUsd: number;
}): number {
  const k = 12; // calibrated market impact coefficient in bps
  const adv = Math.max(50_000, params.advUsd);
  const participation = Math.min(0.25, params.notionalUsd / adv);
  const impactBps = k * Math.max(0.01, params.dailyVol) * Math.sqrt(participation) * 100;
  return Math.min(150, params.halfSpreadBps + impactBps);
}

/**
 * Strictly causal per-bar indicator precomputation (at index t, uses ONLY bars[0..t]).
 */
function precomputeCausalFeatures(bars: CryptoBar[]) {
  const n = bars.length;
  const ema20 = new Array<number>(n).fill(0);
  const ema50 = new Array<number>(n).fill(0);
  const rsi14 = new Array<number>(n).fill(50);
  const zScore20 = new Array<number>(n).fill(0);
  const ewmaVol = new Array<number>(n).fill(0.03);
  const kalmanSlope = new Array<number>(n).fill(0);
  const dd60 = new Array<number>(n).fill(0);
  const adv20Usd = new Array<number>(n).fill(1_000_000);

  const k20 = 2 / 21;
  const k50 = 2 / 51;
  let avgGain = 0;
  let avgLoss = 0;
  let ewmaVar = 0.0009;

  // Causal Kalman state [logP, vel]
  let x0 = Math.log(Math.max(1e-12, bars[0]?.close ?? 1));
  let x1 = 0;
  let p00 = 0.05;
  let p01 = 0;
  let p10 = 0;
  let p11 = 0.005;

  for (let i = 0; i < n; i++) {
    const c = Math.max(1e-12, bars[i].close);
    if (i === 0) {
      ema20[0] = c;
      ema50[0] = c;
      adv20Usd[0] = Math.max(100_000, bars[0].volume * c);
      continue;
    }

    const prevC = Math.max(1e-12, bars[i - 1].close);
    const logR = Math.log(c / prevC);
    ewmaVar = 0.94 * ewmaVar + 0.06 * logR * logR;
    ewmaVol[i] = Math.sqrt(ewmaVar);

    ema20[i] = c * k20 + ema20[i - 1] * (1 - k20);
    ema50[i] = c * k50 + ema50[i - 1] * (1 - k50);

    // RSI 14 Wilder
    const diff = c - prevC;
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (i <= 14) {
      avgGain += gain / 14;
      avgLoss += loss / 14;
    } else {
      avgGain = (avgGain * 13 + gain) / 14;
      avgLoss = (avgLoss * 13 + loss) / 14;
    }
    const rs = avgLoss > 1e-12 ? avgGain / avgLoss : 100;
    rsi14[i] = 100 - 100 / (1 + rs);

    // Z-Score 20 & ADV 20
    if (i >= 20) {
      let s = 0;
      let vSum = 0;
      for (let j = i - 19; j <= i; j++) {
        s += bars[j].close;
        vSum += bars[j].volume * bars[j].close;
      }
      const m = s / 20;
      let varSum = 0;
      for (let j = i - 19; j <= i; j++) {
        varSum += (bars[j].close - m) * (bars[j].close - m);
      }
      const sd = Math.sqrt(varSum / 20);
      zScore20[i] = sd > 1e-12 ? (c - m) / sd : 0;
      adv20Usd[i] = Math.max(100_000, vSum / 20);
    }

    // Rolling 60d drawdown
    let max60 = c;
    for (let j = Math.max(0, i - 59); j <= i; j++) {
      if (bars[j].close > max60) max60 = bars[j].close;
    }
    dd60[i] = (c - max60) / max60;

    // Causal Kalman update
    const z = Math.log(c);
    const R = Math.max(1e-5, Math.min(0.04, ewmaVar * 1.4));
    const qPos = Math.max(1e-6, Math.min(0.01, ewmaVar * 0.12));
    const qVel = Math.max(1e-7, Math.min(0.001, ewmaVar * 0.015));
    const damp = 0.96;
    const x0Pred = x0 + x1;
    const x1Pred = damp * x1;
    const p00Pred = p00 + p01 + p10 + p11 + qPos;
    const p01Pred = damp * (p01 + p11);
    const p10Pred = damp * (p10 + p11);
    const p11Pred = damp * damp * p11 + qVel;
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
    kalmanSlope[i] = x1;
  }

  return { ema20, ema50, rsi14, zScore20, ewmaVol, kalmanSlope, dd60, adv20Usd };
}

function simulateSingleStrategy(params: {
  id: CryptoStrategyId;
  name: string;
  description: string;
  bars: CryptoBar[];
  warmup: number;
  cfg: SimConfig;
  features: ReturnType<typeof precomputeCausalFeatures>;
  newsByDate: Map<string, PointInTimeNewsSignal>;
}): StrategyArenaMetrics {
  const { id, name, description, bars, warmup, cfg, features, newsByDate } = params;

  let cash = cfg.initialCapitalUsd;
  let qty = 0;
  let entryPrice = 0;
  let stopPrice = 0;
  let tpPrice = 0;
  let totalFeesSlippage = 0;
  let totalTradedNotional = 0;
  let tradesCount = 0;
  let winTrades = 0;
  let grossProfit = 0;
  let grossLoss = 0;

  let peakEquity = cfg.initialCapitalUsd;
  let maxDd = 0;
  const equityCurve: Array<{ date: string; valueUsd: number; drawdownPct: number }> = [];
  const dailyRets: number[] = [];
  let prevEquity = cfg.initialCapitalUsd;

  // Target weight decided on close(t), executed on open(t+1) — ZERO look-ahead!
  let pendingTargetWeight: number | null = null;

  for (let t = warmup; t < bars.length; t++) {
    const bar = bars[t];
    const openP = Math.max(1e-12, bar.open);
    const closeP = Math.max(1e-12, bar.close);

    // 1) Execute pending order from previous bar's close(t-1) at today's open(t)
    if (pendingTargetWeight !== null) {
      const equityAtOpen = cash + qty * openP;
      const targetNotional = equityAtOpen * Math.max(0, Math.min(1, pendingTargetWeight));
      const currentNotional = qty * openP;
      const deltaNotional = targetNotional - currentNotional;

      if (Math.abs(deltaNotional) > Math.max(25, equityAtOpen * 0.02)) {
        const slipBps = computeRealisticSlippageBps({
          halfSpreadBps: cfg.halfSpreadBps,
          dailyVol: features.ewmaVol[t - 1] ?? 0.03,
          notionalUsd: Math.abs(deltaNotional),
          advUsd: features.adv20Usd[t - 1] ?? 1_000_000,
        });
        const costFrac = (cfg.feeBps + slipBps) / 10_000;

        if (deltaNotional > 0 && cash > 10) {
          const spend = Math.min(cash, deltaNotional);
          const feeAndSlip = spend * costFrac;
          const execPrice = openP * (1 + slipBps / 10_000);
          const netBuy = Math.max(0, spend - spend * (cfg.feeBps / 10_000));
          const boughtQty = netBuy / execPrice;
          if (qty === 0) entryPrice = execPrice;
          else entryPrice = (entryPrice * qty + execPrice * boughtQty) / (qty + boughtQty);
          qty += boughtQty;
          cash -= spend;
          totalFeesSlippage += feeAndSlip;
          totalTradedNotional += spend;
          if (id !== "BUY_AND_HOLD") {
            stopPrice = entryPrice * (1 - cfg.stopLossPct);
            tpPrice = entryPrice * (1 + cfg.takeProfitPct);
          }
        } else if (deltaNotional < 0 && qty > 0) {
          const sellFraction = Math.min(1, Math.abs(deltaNotional) / Math.max(1e-9, currentNotional));
          const sellQty = qty * sellFraction;
          const execPrice = openP * (1 - slipBps / 10_000);
          const grossProceeds = sellQty * execPrice;
          const fee = grossProceeds * (cfg.feeBps / 10_000);
          const slipCost = sellQty * openP * (slipBps / 10_000);
          const netProceeds = grossProceeds - fee;
          const pnl = (execPrice - entryPrice) * sellQty - fee;
          cash += netProceeds;
          qty -= sellQty;
          if (qty < 1e-10) {
            qty = 0;
            stopPrice = 0;
            tpPrice = 0;
          }
          totalFeesSlippage += fee + slipCost;
          totalTradedNotional += grossProceeds;
          tradesCount++;
          if (pnl >= 0) {
            winTrades++;
            grossProfit += pnl;
          } else {
            grossLoss += Math.abs(pnl);
          }
        }
      }
      pendingTargetWeight = null;
    }

    // 2) Intra-bar SL / TP check (adverse order first: if BOTH hit in same bar, SL executes first!)
    if (qty > 0 && id !== "BUY_AND_HOLD" && stopPrice > 0) {
      const slHit = bar.low <= stopPrice;
      const tpHit = tpPrice > 0 && bar.high >= tpPrice;
      if (slHit || tpHit) {
        const triggerPrice = slHit ? Math.min(openP, stopPrice) : Math.max(openP, tpPrice);
        const slipBps = computeRealisticSlippageBps({
          halfSpreadBps: cfg.halfSpreadBps,
          dailyVol: features.ewmaVol[t] ?? 0.03,
          notionalUsd: qty * triggerPrice,
          advUsd: features.adv20Usd[t] ?? 1_000_000,
        });
        const execPrice = triggerPrice * (1 - slipBps / 10_000);
        const gross = qty * execPrice;
        const fee = gross * (cfg.feeBps / 10_000);
        const pnl = (execPrice - entryPrice) * qty - fee;
        cash += gross - fee;
        totalFeesSlippage += fee + qty * triggerPrice * (slipBps / 10_000);
        totalTradedNotional += gross;
        qty = 0;
        stopPrice = 0;
        tpPrice = 0;
        tradesCount++;
        if (pnl >= 0) {
          winTrades++;
          grossProfit += pnl;
        } else {
          grossLoss += Math.abs(pnl);
        }
      }
    }

    // 3) Mark-to-market at close(t)
    const equity = cash + qty * closeP;
    if (equity > peakEquity) peakEquity = equity;
    const dd = (equity - peakEquity) / peakEquity;
    if (dd < maxDd) maxDd = dd;

    if (prevEquity > 0) {
      dailyRets.push((equity - prevEquity) / prevEquity);
    }
    prevEquity = equity;

    equityCurve.push({
      date: bar.openTime,
      valueUsd: Number(equity.toFixed(2)),
      drawdownPct: Number((dd * 100).toFixed(2)),
    });

    // 4) Compute CAUSAL signal at close(t) -> will execute at open(t+1)
    const volAnn = (features.ewmaVol[t] ?? 0.03) * Math.sqrt(365);
    const slope = features.kalmanSlope[t] ?? 0;
    const e20 = features.ema20[t];
    const e50 = features.ema50[t];
    const rsi = features.rsi14[t];
    const z20 = features.zScore20[t];
    const ddNow = features.dd60[t];

    if (id === "BUY_AND_HOLD") {
      if (t === warmup) pendingTargetWeight = 1.0;
    } else if (id === "TREND_KALMAN_EMA") {
      const bull = closeP > e50 && e20 > e50 && slope > 0;
      const exit = closeP < e50 || slope < -0.001;
      if (bull && qty === 0) pendingTargetWeight = 0.9;
      else if (exit && qty > 0) pendingTargetWeight = 0;
    } else if (id === "MEAN_REVERSION_ZSCORE_RSI") {
      if (qty === 0 && z20 <= -1.6 && rsi <= 34 && ddNow > -0.38) {
        pendingTargetWeight = 0.7;
      } else if (qty > 0 && (z20 >= 0.4 || rsi >= 62)) {
        pendingTargetWeight = 0;
      }
    } else if (id === "QUANT_SCIENCE_MULTIFACTOR") {
      // Vol-targeted position sizing (target 35% ann vol, capped at 90% spot)
      const volWeight = Math.min(0.9, Math.max(0.2, 0.35 / Math.max(0.2, volAnn)));
      const crashGuard = volAnn > 1.05 || ddNow < -0.28;
      const trendSignal = slope > 0.0005 && closeP > e50;
      const oversoldBounce = z20 < -1.8 && rsi < 32 && !crashGuard;
      if (crashGuard) {
        if (qty > 0) pendingTargetWeight = 0;
      } else if (trendSignal) {
        pendingTargetWeight = volWeight;
      } else if (oversoldBounce) {
        pendingTargetWeight = volWeight * 0.65;
      } else if (qty > 0 && slope < -0.001 && closeP < e20) {
        pendingTargetWeight = 0;
      }
    } else if (id === "QUANT_SCIENCE_REGIME_NEWS") {
      const volWeight = Math.min(0.9, Math.max(0.2, 0.35 / Math.max(0.2, volAnn)));
      const newsSig = newsByDate.get(bar.openTime);
      const newsShockDown = newsSig && (newsSig.isStructuralShock || newsSig.sentimentScore <= -0.45);
      const newsBoost = newsSig && newsSig.sentimentScore >= 0.4 ? 1.1 : 1.0;
      const crashGuard = volAnn > 0.95 || ddNow < -0.25 || Boolean(newsShockDown);

      if (crashGuard) {
        if (qty > 0) pendingTargetWeight = 0;
      } else if (slope > 0.0004 && closeP > e50) {
        pendingTargetWeight = Math.min(0.95, volWeight * newsBoost);
      } else if (z20 < -1.7 && rsi < 33) {
        pendingTargetWeight = volWeight * 0.6;
      } else if (qty > 0 && slope < -0.0008 && closeP < e20) {
        pendingTargetWeight = 0;
      }
    }
  }

  const finalEquity = equityCurve[equityCurve.length - 1]?.valueUsd ?? cfg.initialCapitalUsd;
  const totalReturn = (finalEquity - cfg.initialCapitalUsd) / cfg.initialCapitalUsd;
  const years = Math.max(1 / 365, equityCurve.length / 365);
  const cagr = Math.pow(Math.max(0.01, finalEquity / cfg.initialCapitalUsd), 1 / years) - 1;

  const avgRet = dailyRets.length ? dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length : 0;
  const stdRet =
    dailyRets.length > 1
      ? Math.sqrt(dailyRets.reduce((a, r) => a + (r - avgRet) * (r - avgRet), 0) / (dailyRets.length - 1))
      : 0;
  const downRets = dailyRets.filter((r) => r < 0);
  const downStd =
    downRets.length > 1
      ? Math.sqrt(downRets.reduce((a, r) => a + r * r, 0) / downRets.length)
      : stdRet;

  const sharpe365 = stdRet > 1e-10 ? (avgRet / stdRet) * Math.sqrt(365) : 0;
  // Standard error of annualized Sharpe (Lo 2002): SE(SR_daily) = sqrt((1 + 0.5*SR_d^2)/T)
  const srDaily = stdRet > 1e-10 ? avgRet / stdRet : 0;
  const seAnn = dailyRets.length > 5 ? Math.sqrt((1 + 0.5 * srDaily * srDaily) / dailyRets.length) * Math.sqrt(365) : 2;
  const sharpeCiLow = sharpe365 - 1.96 * seAnn;
  const sharpeCiHigh = sharpe365 + 1.96 * seAnn;
  // Deflated Sharpe probability (N=5 trials expected max Z ≈ 1.163)
  const zMultiTest = (sharpe365 - 1.163 * seAnn) / Math.max(1e-6, seAnn);
  const normCdf = (x: number) => 0.5 * (1 + Math.sign(x) * Math.sqrt(1 - Math.exp((-2 * x * x) / Math.PI)));
  const deflatedSharpeProbPct = Math.max(0, Math.min(100, normCdf(zMultiTest) * 100));

  // Untouched final 30% Out-of-Sample Holdout window
  const oosStartIdx = Math.floor(equityCurve.length * 0.7);
  const oosSlice = equityCurve.slice(oosStartIdx);
  const oosRets = dailyRets.slice(oosStartIdx);
  const oosAvg = oosRets.length ? oosRets.reduce((a, b) => a + b, 0) / oosRets.length : 0;
  const oosStd =
    oosRets.length > 1
      ? Math.sqrt(oosRets.reduce((a, r) => a + (r - oosAvg) * (r - oosAvg), 0) / (oosRets.length - 1))
      : 0;
  const oosHoldoutSharpe365 = oosStd > 1e-10 ? (oosAvg / oosStd) * Math.sqrt(365) : 0;
  const oosHoldoutReturnPct =
    oosSlice.length >= 2 && oosSlice[0].valueUsd > 0
      ? ((oosSlice[oosSlice.length - 1].valueUsd - oosSlice[0].valueUsd) / oosSlice[0].valueUsd) * 100
      : 0;

  const sortino365 = downStd > 1e-10 ? (avgRet / downStd) * Math.sqrt(365) : 0;
  const calmar = Math.abs(maxDd) > 1e-6 ? cagr / Math.abs(maxDd) : 0;
  const winRate = tradesCount > 0 ? (winTrades / tradesCount) * 100 : 0;
  const profitFactor = grossLoss > 1e-6 ? grossProfit / grossLoss : grossProfit > 0 ? 9.99 : 0;
  const expectancy = tradesCount > 0 ? (grossProfit - grossLoss) / tradesCount : 0;

  return {
    id,
    name,
    description,
    initialCapitalUsd: cfg.initialCapitalUsd,
    finalCapitalUsd: Number(finalEquity.toFixed(2)),
    totalReturnPct: Number((totalReturn * 100).toFixed(2)),
    cagrPct: Number((cagr * 100).toFixed(2)),
    sharpe365: Number(sharpe365.toFixed(2)),
    sharpeCiLow: Number(sharpeCiLow.toFixed(2)),
    sharpeCiHigh: Number(sharpeCiHigh.toFixed(2)),
    deflatedSharpeProbPct: Number(deflatedSharpeProbPct.toFixed(1)),
    oosHoldoutSharpe365: Number(oosHoldoutSharpe365.toFixed(2)),
    oosHoldoutReturnPct: Number(oosHoldoutReturnPct.toFixed(2)),
    sortino365: Number(sortino365.toFixed(2)),
    calmar: Number(calmar.toFixed(2)),
    maxDrawdownPct: Number((maxDd * 100).toFixed(2)),
    winRatePct: Number(winRate.toFixed(1)),
    profitFactor: Number(Math.min(99, profitFactor).toFixed(2)),
    expectancyUsd: Number(expectancy.toFixed(2)),
    tradesCount,
    turnoverRatio: Number((totalTradedNotional / cfg.initialCapitalUsd).toFixed(2)),
    totalFeesAndSlippageUsd: Number(totalFeesSlippage.toFixed(2)),
    equityCurve,
  };
}

/**
 * Runs the 5-Strategy Causal Walk-Forward Arena on identical bars, latency, fees & slippage.
 */
export function runCryptoWalkForwardArena(params: {
  assetKey: string;
  symbol: string;
  bars: CryptoBar[];
  initialCapitalUsd?: number;
  feeBps?: number;
  halfSpreadBps?: number;
  stopLossPct?: number;
  takeProfitPct?: number;
  pointInTimeNews?: PointInTimeNewsSignal[];
}): WalkForwardArenaReport {
  const { assetKey, symbol, bars } = params;
  const warmup = Math.min(60, Math.max(20, Math.floor(bars.length * 0.15)));
  const cfg: SimConfig = {
    initialCapitalUsd: Math.max(100, params.initialCapitalUsd ?? 10_000),
    feeBps: params.feeBps ?? 10,
    halfSpreadBps: params.halfSpreadBps ?? 5,
    stopLossPct: params.stopLossPct ?? 0.08,
    takeProfitPct: params.takeProfitPct ?? 0.2,
  };

  const features = precomputeCausalFeatures(bars);
  const newsByDate = new Map<string, PointInTimeNewsSignal>();
  for (const n of params.pointInTimeNews ?? []) {
    newsByDate.set(n.availableDate, n);
  }
  const sortedNewsDates = Array.from(newsByDate.keys()).sort();

  const specs: Array<{ id: CryptoStrategyId; name: string; description: string }> = [
    {
      id: "BUY_AND_HOLD",
      name: "Buy & Hold (Benchmark Naïf)",
      description: "Achat 100 % spot au jour 1 sans timing. Référence obligatoire pour mesurer la vraie valeur ajoutée.",
    },
    {
      id: "TREND_KALMAN_EMA",
      name: "Tendance Kalman + EMA 20/50",
      description: "Suit la pente du Filtre de Kalman 1D confirmée par EMA 20/50 avec Stop-Loss 8 %.",
    },
    {
      id: "MEAN_REVERSION_ZSCORE_RSI",
      name: "Mean-Reversion Z-Score + RSI",
      description: "Achète les excès baissiers statistiques (Z ≤ -1,6 & RSI ≤ 34) et sort au retour vers la moyenne.",
    },
    {
      id: "QUANT_SCIENCE_MULTIFACTOR",
      name: "Quant-Science Multi-Facteurs",
      description: "Combine Kalman + ciblage de volatilité GARCH/EWMA + garde-fou crash (vol > 105 % ou DD < -28 %).",
    },
    {
      id: "QUANT_SCIENCE_REGIME_NEWS",
      name: "Quant-Science + Régime & Actus",
      description: "Ajoute un filtre d'actualités point-in-time (strictement available_at ≤ t, zéro fuite future).",
    },
  ];

  const strategies = specs.map((s) =>
    simulateSingleStrategy({
      ...s,
      bars,
      warmup,
      cfg,
      features,
      newsByDate,
    })
  );

  const bh = strategies[0];
  let best = strategies[0];
  for (const st of strategies) {
    if (st.sharpe365 > best.sharpe365) best = st;
  }
  const beatsBh = strategies.slice(1).filter((s) => s.sharpe365 > bh.sharpe365 && s.finalCapitalUsd > bh.finalCapitalUsd).length;

  const periodStart = bars[warmup]?.openTime ?? bars[0]?.openTime ?? "";
  const periodEnd = bars[bars.length - 1]?.openTime ?? "";
  const inputBarsSha256 = crypto
    .createHash("sha256")
    .update(bars.map((b) => `${b.openTime}:${b.open}:${b.high}:${b.low}:${b.close}:${b.volume}`).join("|"))
    .digest("hex");
  const manifestHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        engineVersion: SCIENCE_ENGINE_VERSION,
        assetKey,
        periodStart,
        periodEnd,
        totalBars: bars.length,
        warmup,
        inputBarsSha256,
        cfg,
        newsSignals: Array.from(newsByDate.entries()).sort(([a], [b]) => a.localeCompare(b)),
      })
    )
    .digest("hex");

  return {
    assetKey,
    symbol,
    periodStart,
    periodEnd,
    totalBars: bars.length,
    warmupBars: warmup,
    testBars: Math.max(0, bars.length - warmup),
    feeBps: cfg.feeBps,
    halfSpreadBps: cfg.halfSpreadBps,
    newsArchiveStartDate: sortedNewsDates[0] ?? null,
    newsSignalsUsed: newsByDate.size,
    strategies,
    bestStrategyBySharpe: best.id,
    beatsBuyAndHoldCount: beatsBh,
    manifestHash,
    causalityAudit: {
      signalCloseToNextOpenEnforced: true,
      spotOnlyNoLeverage: true,
      adverseIntraBarOrderEnforced: true,
      pointInTimeNewsOnly: true,
    },
    disclaimer:
      "Backtest causal en mode SIMULATION (signal clôture t → exécution ouverture t+1, frais + slippage inclus). Les performances passées ne préjugent jamais des performances futures.",
  };
}
