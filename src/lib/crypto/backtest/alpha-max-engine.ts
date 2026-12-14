import crypto from "crypto";
import { CryptoBar } from "../providers/market";
import { createSeededRng, SCIENCE_ENGINE_VERSION } from "../quant/science-engine";
import { CryptoSector } from "../db/schema";

export interface MultiAssetInput {
  assetKey: string;
  symbol: string;
  name: string;
  sector: CryptoSector;
  bars: CryptoBar[];
  latestFundingRate?: number | null;
}

export interface TodayCryptoSignal {
  assetKey: string;
  symbol: string;
  name: string;
  sector: CryptoSector;
  lastPriceUsd: number;
  ret7dPct: number;
  ret30dPct: number;
  atr14Pct: number;
  momentumScore: number;
  squeezeBreakout: boolean;
  capitulationSignal: boolean;
  engineTag: "MOMENTUM" | "SQUEEZE" | "CAPITULATION" | "WATCH";
  chandelierStopUsd: number;
  recommendedWeightPct: number;
  fundingRate: number | null;
}

export interface AlphaMaxPortfolioResult {
  id: "ALPHA_MAX_SPOT" | "ALPHA_MAX_CONVEXITY" | "BTC_BUY_HOLD" | "EQUAL_WEIGHT_1N";
  name: string;
  description: string;
  initialCapital: number;
  finalCapital: number;
  multipleX: number;
  totalReturnPct: number;
  cagrPct: number;
  sharpe365: number;
  sortino365: number;
  calmar: number;
  maxDrawdownPct: number;
  tradesCount: number;
  winRatePct: number;
  totalCosts: number;
  oosHoldoutSharpe365: number;
  oosHoldoutReturnPct: number;
  equityCurve: Array<{ date: string; value: number; drawdownPct: number }>;
}

export interface BootstrapTargetStats {
  horizonYears: number;
  samples: number;
  blockDays: number;
  initialCapital: number;
  targetCapital: number;
  pReachTargetPct: number;
  pReach10xPct: number;
  pLose50Pct: number;
  pLose90Pct: number;
  medianFinalCapital: number;
  p90FinalCapital: number;
  p10FinalCapital: number;
}

export interface AlphaMaxReport {
  periodStart: string;
  periodEnd: string;
  totalDays: number;
  universeCount: number;
  topK: number;
  initialCapital: number;
  targetCapital: number;
  regimeToday: {
    btcAboveEma50: boolean;
    breadthAboveEma50Pct: number;
    attackModeActive: boolean;
    summary: string;
  };
  portfolios: AlphaMaxPortfolioResult[];
  costStress: {
    x1Final: number;
    x2Final: number;
    x3Final: number;
    survives2xCosts: boolean;
  };
  bootstrap: BootstrapTargetStats;
  todaySignals: TodayCryptoSignal[];
  manifestHash: string;
  warnings: string[];
}

interface AssetFeatures {
  assetKey: string;
  symbol: string;
  name: string;
  sector: CryptoSector;
  fundingRate: number;
  byDate: Map<string, CryptoBar>;
  close: Float64Array;
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  volume: Float64Array;
  valid: Uint8Array;
  ema50: Float64Array;
  atr14: Float64Array;
  ret7: Float64Array;
  ret14: Float64Array;
  ret30: Float64Array;
  vol14: Float64Array;
  vol30: Float64Array;
  continuity: Float64Array; // % positive days over last 20d
  volZ: Float64Array;
  high20: Float64Array;
  squeeze: Uint8Array;
}

function zScores(values: number[]): number[] {
  const finite = values.filter((v) => Number.isFinite(v));
  if (finite.length < 2) return values.map(() => 0);
  const m = finite.reduce((a, b) => a + b, 0) / finite.length;
  const sd = Math.sqrt(finite.reduce((a, v) => a + (v - m) * (v - m), 0) / finite.length);
  if (sd < 1e-12) return values.map(() => 0);
  return values.map((v) => (Number.isFinite(v) ? Math.max(-3, Math.min(3, (v - m) / sd)) : 0));
}

function precomputeAssetFeatures(asset: MultiAssetInput, dates: string[]): AssetFeatures {
  const n = dates.length;
  const byDate = new Map(asset.bars.map((b) => [b.openTime, b]));
  const close = new Float64Array(n);
  const open = new Float64Array(n);
  const high = new Float64Array(n);
  const low = new Float64Array(n);
  const volume = new Float64Array(n);
  const valid = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    const b = byDate.get(dates[i]);
    if (b && b.close > 0 && b.open > 0) {
      close[i] = b.close;
      open[i] = b.open;
      high[i] = Math.max(b.high, b.open, b.close);
      low[i] = Math.min(b.low, b.open, b.close);
      volume[i] = Math.max(0, b.volume);
      valid[i] = 1;
    }
  }

  const ema50 = new Float64Array(n);
  const atr14 = new Float64Array(n);
  const ret7 = new Float64Array(n);
  const ret14 = new Float64Array(n);
  const ret30 = new Float64Array(n);
  const vol14 = new Float64Array(n);
  const vol30 = new Float64Array(n);
  const continuity = new Float64Array(n);
  const volZ = new Float64Array(n);
  const high20 = new Float64Array(n);
  const squeeze = new Uint8Array(n);

  const k50 = 2 / 51;
  let lastValidIdx = -1;
  const bbWidths: number[] = [];

  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    if (lastValidIdx === -1) {
      ema50[i] = close[i];
      atr14[i] = Math.max(high[i] - low[i], close[i] * 0.03);
      lastValidIdx = i;
      continue;
    }

    ema50[i] = close[i] * k50 + ema50[lastValidIdx] * (1 - k50);
    const tr = Math.max(
      high[i] - low[i],
      Math.abs(high[i] - close[lastValidIdx]),
      Math.abs(low[i] - close[lastValidIdx])
    );
    atr14[i] = (atr14[lastValidIdx] * 13 + tr) / 14;

    if (i >= 7 && valid[i - 7]) ret7[i] = close[i] / close[i - 7] - 1;
    if (i >= 14 && valid[i - 14]) ret14[i] = close[i] / close[i - 14] - 1;
    if (i >= 30 && valid[i - 30]) ret30[i] = close[i] / close[i - 30] - 1;

    if (i >= 30) {
      let s14 = 0;
      let c14 = 0;
      let s30 = 0;
      let c30 = 0;
      let posDays = 0;
      let days20 = 0;
      let h20 = 0;
      let sum20 = 0;
      let vSum = 0;
      let vCnt = 0;

      for (let j = i - 29; j <= i; j++) {
        if (!valid[j] || !valid[j - 1]) continue;
        const lr = Math.log(close[j] / close[j - 1]);
        s30 += lr * lr;
        c30++;
        if (j > i - 14) {
          s14 += lr * lr;
          c14++;
        }
        if (j > i - 20) {
          if (lr > 0) posDays++;
          days20++;
          sum20 += close[j];
          if (j < i && high[j] > h20) h20 = high[j];
          vSum += volume[j];
          vCnt++;
        }
      }
      vol14[i] = c14 >= 8 ? Math.sqrt(s14 / c14) : 0.04;
      vol30[i] = c30 >= 15 ? Math.sqrt(s30 / c30) : 0.04;
      continuity[i] = days20 > 0 ? posDays / days20 : 0.5;
      high20[i] = h20;

      if (days20 >= 15 && vCnt >= 15) {
        const m20 = sum20 / days20;
        let sq = 0;
        const vMean = vSum / vCnt;
        let vSq = 0;
        for (let j = i - 19; j <= i; j++) {
          if (!valid[j]) continue;
          sq += (close[j] - m20) * (close[j] - m20);
          vSq += (volume[j] - vMean) * (volume[j] - vMean);
        }
        const sd20 = Math.sqrt(sq / days20);
        const vSd = Math.sqrt(vSq / vCnt);
        volZ[i] = vSd > 1e-9 ? (volume[i] - vMean) / vSd : 0;

        // Bollinger inside Keltner squeeze check: 2*sd20 < 1.5*ATR14
        const bbWidth = m20 > 0 ? (4 * sd20) / m20 : 1;
        bbWidths.push(bbWidth);
        const recentWidths = bbWidths.slice(-60);
        const rankBelow = recentWidths.filter((w) => w <= bbWidth).length / Math.max(1, recentWidths.length);
        const bbInsideKc = 2 * sd20 < 1.6 * atr14[i];
        if (bbInsideKc && rankBelow <= 0.25) {
          squeeze[i] = 1;
        }
      }
    }

    lastValidIdx = i;
  }

  return {
    assetKey: asset.assetKey,
    symbol: asset.symbol,
    name: asset.name,
    sector: asset.sector,
    fundingRate: asset.latestFundingRate ?? 0.0001,
    byDate,
    close,
    open,
    high,
    low,
    volume,
    valid,
    ema50,
    atr14,
    ret7,
    ret14,
    ret30,
    vol14,
    vol30,
    continuity,
    volZ,
    high20,
    squeeze,
  };
}

function summarizeCurve(params: {
  id: AlphaMaxPortfolioResult["id"];
  name: string;
  description: string;
  initialCapital: number;
  curve: Array<{ date: string; value: number; drawdownPct: number }>;
  tradesCount: number;
  winTrades: number;
  totalCosts: number;
}): AlphaMaxPortfolioResult {
  const { id, name, description, initialCapital, curve, tradesCount, winTrades, totalCosts } = params;
  const finalCap = curve[curve.length - 1]?.value ?? initialCapital;
  const totalRet = (finalCap - initialCapital) / initialCapital;
  const years = Math.max(1 / 365, curve.length / 365);
  const cagr = Math.pow(Math.max(0.001, finalCap / initialCapital), 1 / years) - 1;
  const maxDd = curve.reduce((m, p) => Math.min(m, p.drawdownPct), 0);

  const rets: number[] = [];
  for (let i = 1; i < curve.length; i++) {
    if (curve[i - 1].value > 0) rets.push((curve[i].value - curve[i - 1].value) / curve[i - 1].value);
  }
  const avg = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const std =
    rets.length > 1 ? Math.sqrt(rets.reduce((a, r) => a + (r - avg) * (r - avg), 0) / (rets.length - 1)) : 0;
  const down = rets.filter((r) => r < 0);
  const downStd = down.length > 1 ? Math.sqrt(down.reduce((a, r) => a + r * r, 0) / down.length) : std;

  const sharpe = std > 1e-10 ? (avg / std) * Math.sqrt(365) : 0;
  const sortino = downStd > 1e-10 ? (avg / downStd) * Math.sqrt(365) : 0;
  const calmar = Math.abs(maxDd) > 1e-4 ? (cagr * 100) / Math.abs(maxDd) : 0;

  // Untouched final 30% OOS Holdout
  const oosIdx = Math.floor(curve.length * 0.7);
  const oosRets = rets.slice(oosIdx);
  const oosAvg = oosRets.length ? oosRets.reduce((a, b) => a + b, 0) / oosRets.length : 0;
  const oosStd =
    oosRets.length > 1
      ? Math.sqrt(oosRets.reduce((a, r) => a + (r - oosAvg) * (r - oosAvg), 0) / (oosRets.length - 1))
      : 0;
  const oosSharpe = oosStd > 1e-10 ? (oosAvg / oosStd) * Math.sqrt(365) : 0;
  const oosRet =
    curve.length - oosIdx >= 2 && curve[oosIdx].value > 0
      ? ((curve[curve.length - 1].value - curve[oosIdx].value) / curve[oosIdx].value) * 100
      : 0;

  return {
    id,
    name,
    description,
    initialCapital,
    finalCapital: Number(finalCap.toFixed(2)),
    multipleX: Number((finalCap / initialCapital).toFixed(2)),
    totalReturnPct: Number((totalRet * 100).toFixed(1)),
    cagrPct: Number((cagr * 100).toFixed(1)),
    sharpe365: Number(sharpe.toFixed(2)),
    sortino365: Number(sortino.toFixed(2)),
    calmar: Number(calmar.toFixed(2)),
    maxDrawdownPct: Number(maxDd.toFixed(1)),
    tradesCount,
    winRatePct: tradesCount > 0 ? Number(((winTrades / tradesCount) * 100).toFixed(1)) : 0,
    totalCosts: Number(totalCosts.toFixed(2)),
    oosHoldoutSharpe365: Number(oosSharpe.toFixed(2)),
    oosHoldoutReturnPct: Number(oosRet.toFixed(1)),
    equityCurve: curve,
  };
}

/**
 * Simulates the consolidated 3-engine Alpha-Max book strictly causally (signal close t -> exec open t+1).
 */
function simulateAlphaMaxBook(params: {
  mode: "ALPHA_MAX_SPOT" | "ALPHA_MAX_CONVEXITY";
  dates: string[];
  warmup: number;
  assets: AssetFeatures[];
  btcIdx: number;
  initialCapital: number;
  topK: number;
  costMultiplier: number; // 1, 2, or 3 for cost stress testing
}) {
  const { mode, dates, warmup, assets, btcIdx, initialCapital, topK, costMultiplier } = params;
  const feeSlipFrac = ((10 + 8) / 10_000) * costMultiplier; // 18 bps base per leg * stress

  interface Pos {
    qty: number;
    entryPrice: number;
    initialRiskPerUnit: number; // 1R = entry - initialStop
    highestSinceEntry: number;
    stopPrice: number;
    pyramidsDone: number; // 0, 1 (+1R), 2 (+2R)
    engine: "MOMENTUM" | "SQUEEZE" | "CAPITULATION";
  }

  let cash = initialCapital;
  const positions = new Map<number, Pos>(); // assetIdx -> Pos
  let tradesCount = 0;
  let winTrades = 0;
  let totalCosts = 0;
  let peakEq = initialCapital;
  const curve: Array<{ date: string; value: number; drawdownPct: number }> = [];

  // Pending target allocations decided at close(t-1), executed at open(t)
  let pendingTargets: Array<{ idx: number; targetWeight: number; engine: Pos["engine"] }> = [];
  const pendingExits = new Set<number>();

  for (let t = warmup; t < dates.length; t++) {
    // 1) Execute pending exits at open(t)
    for (const idx of pendingExits) {
      const pos = positions.get(idx);
      const a = assets[idx];
      if (!pos || !a.valid[t]) continue;
      const execP = a.open[t] * (1 - feeSlipFrac);
      const proceeds = pos.qty * execP;
      const cost = pos.qty * a.open[t] * feeSlipFrac;
      const pnl = (execP - pos.entryPrice) * pos.qty;
      cash += proceeds;
      totalCosts += cost;
      tradesCount++;
      if (pnl > 0) winTrades++;
      positions.delete(idx);
    }
    pendingExits.clear();

    // 2) Execute pending entries / rebalances at open(t)
    if (pendingTargets.length > 0) {
      let equityAtOpen = cash;
      for (const [idx, pos] of positions.entries()) {
        const p = assets[idx].valid[t] ? assets[idx].open[t] : pos.entryPrice;
        equityAtOpen += pos.qty * p;
      }

      for (const tgt of pendingTargets) {
        const a = assets[tgt.idx];
        if (!a.valid[t]) continue;
        const openP = a.open[t];
        const desiredNotional = equityAtOpen * tgt.targetWeight;
        const existing = positions.get(tgt.idx);
        const curNotional = existing ? existing.qty * openP : 0;
        const delta = desiredNotional - curNotional;

        if (delta > Math.max(5, equityAtOpen * 0.03) && cash > 5) {
          const spend = Math.min(cash, delta);
          const execP = openP * (1 + feeSlipFrac);
          const bought = spend / execP;
          const cost = spend * feeSlipFrac;
          totalCosts += cost;
          cash -= spend;
          const atr = Math.max(a.atr14[t - 1] || openP * 0.04, openP * 0.02);
          const initStop = Math.max(openP * 0.5, openP - 3.5 * atr);

          if (!existing) {
            positions.set(tgt.idx, {
              qty: bought,
              entryPrice: execP,
              initialRiskPerUnit: Math.max(execP * 0.04, execP - initStop),
              highestSinceEntry: execP,
              stopPrice: initStop,
              pyramidsDone: 0,
              engine: tgt.engine,
            });
          } else {
            const newQty = existing.qty + bought;
            existing.entryPrice = (existing.entryPrice * existing.qty + execP * bought) / newQty;
            existing.qty = newQty;
          }
        }
      }
      pendingTargets = [];
    }

    // 3) Intra-bar Chandelier Trailing Stop (strictly causal: test prior stop before updating for t+1) & Pyramiding
    for (const [idx, pos] of Array.from(positions.entries())) {
      const a = assets[idx];
      if (!a.valid[t]) continue;

      // Check Stop-Loss hit intra-bar against causal stop known entering bar t (adverse execution)
      if (a.low[t] <= pos.stopPrice) {
        const triggerP = Math.min(a.open[t], pos.stopPrice);
        const execP = triggerP * (1 - feeSlipFrac);
        const proceeds = pos.qty * execP;
        totalCosts += pos.qty * triggerP * feeSlipFrac;
        const pnl = (execP - pos.entryPrice) * pos.qty;
        cash += proceeds;
        tradesCount++;
        if (pnl > 0) winTrades++;
        positions.delete(idx);
        continue;
      }

      // Position survived bar t: update highestSinceEntry and ratchet Chandelier Stop for bar t+1 (never moves down!)
      if (a.high[t] > pos.highestSinceEntry) {
        pos.highestSinceEntry = a.high[t];
      }
      const atr = Math.max(a.atr14[t] || a.close[t] * 0.04, a.close[t] * 0.02);
      const chandelier = pos.highestSinceEntry - (pos.engine === "CAPITULATION" ? 2.2 : 3.5) * atr;
      if (chandelier > pos.stopPrice) pos.stopPrice = chandelier;

      // Convexity mode: Pyramid on winning trades (+1R and +2R) at close(t) while raising stop toward breakeven for t+1!
      if (mode === "ALPHA_MAX_CONVEXITY" && pos.pyramidsDone < 2 && cash > 5) {
        const rMultiple = (a.close[t] - pos.entryPrice) / Math.max(1e-9, pos.initialRiskPerUnit);
        if ((pos.pyramidsDone === 0 && rMultiple >= 1.0) || (pos.pyramidsDone === 1 && rMultiple >= 2.0)) {
          const addFrac = pos.pyramidsDone === 0 ? 0.5 : 0.25;
          const addSpend = Math.min(cash, pos.qty * a.close[t] * addFrac);
          if (addSpend > 5) {
            const execP = a.close[t] * (1 + feeSlipFrac);
            const addQty = addSpend / execP;
            pos.entryPrice = (pos.entryPrice * pos.qty + execP * addQty) / (pos.qty + addQty);
            pos.qty += addQty;
            cash -= addSpend;
            totalCosts += addSpend * feeSlipFrac;
            pos.pyramidsDone++;
            // Lock stop at breakeven minimum after pyramiding (applies from bar t+1)
            pos.stopPrice = Math.max(pos.stopPrice, pos.entryPrice * 0.995);
          }
        }
      }
    }

    // 4) Mark-to-market at close(t)
    let equity = cash;
    for (const [idx, pos] of positions.entries()) {
      const a = assets[idx];
      equity += pos.qty * (a.valid[t] ? a.close[t] : pos.entryPrice);
    }
    if (equity > peakEq) peakEq = equity;
    const ddPct = peakEq > 0 ? ((equity - peakEq) / peakEq) * 100 : 0;
    curve.push({ date: dates[t], value: Number(equity.toFixed(2)), drawdownPct: Number(ddPct.toFixed(2)) });

    // 5) Compute CAUSAL signals at close(t) for next bar open(t+1)
    const btc = assets[btcIdx];
    const btcHealthy = btc && btc.valid[t] ? btc.close[t] > btc.ema50[t] : true;

    let validCount = 0;
    let aboveEma50 = 0;
    const activeIndices: number[] = [];
    for (let i = 0; i < assets.length; i++) {
      if (assets[i].valid[t] && assets[i].ema50[t] > 0) {
        validCount++;
        activeIndices.push(i);
        if (assets[i].close[t] > assets[i].ema50[t]) aboveEma50++;
      }
    }
    const breadth = validCount > 0 ? aboveEma50 / validCount : 0;
    const attackMode = btcHealthy && breadth >= 0.48;

    // Cross-sectional z-scores across active assets at bar t
    const r30v = activeIndices.map((i) => assets[i].ret30[t] / Math.max(0.01, assets[i].vol30[t]));
    const r14v = activeIndices.map((i) => assets[i].ret14[t] / Math.max(0.01, assets[i].vol14[t]));
    const accel = activeIndices.map((i) => assets[i].ret7[t] - (assets[i].ret30[t] * 7) / 30);
    const cont = activeIndices.map((i) => assets[i].continuity[t]);
    const vAnom = activeIndices.map((i) => assets[i].volZ[t]);

    const zr30 = zScores(r30v);
    const zr14 = zScores(r14v);
    const zAcc = zScores(accel);
    const zCont = zScores(cont);
    const zVol = zScores(vAnom);

    const scored = activeIndices.map((idx, pos) => ({
      idx,
      score: 0.3 * zr30[pos] + 0.2 * zr14[pos] + 0.2 * zAcc[pos] + 0.15 * zCont[pos] + 0.1 * zVol[pos],
      squeezeBreakout:
        assets[idx].squeeze[t] === 1 &&
        assets[idx].high20[t] > 0 &&
        assets[idx].close[t] > assets[idx].high20[t] &&
        assets[idx].volZ[t] >= 1.6 &&
        assets[idx].close[t] - assets[idx].high20[t] <= 2 * Math.max(1e-9, assets[idx].atr14[t]),
      capitulation:
        btc && btc.valid[t]
          ? assets[idx].ret7[t] - btc.ret7[t] < -0.18 &&
            assets[idx].volZ[t] >= 1.8 &&
            assets[idx].close[t] > (assets[idx].high[t] + assets[idx].low[t]) / 2
          : false,
    }));

    scored.sort((a, b) => b.score - a.score);

    // Rebalance every 7 days for Momentum (cuts turnover & whipsaw!) + immediate triggers for Squeeze/Capitulation/Regime-Off
    if (!attackMode) {
      // Defensive: exit Momentum/Squeeze positions when market regime breaks down
      for (const [idx, pos] of positions.entries()) {
        if (pos.engine !== "CAPITULATION") pendingExits.add(idx);
      }
      // Engine C (Capitulation) can still take small 10% tactical bounce trades
      const capCand = scored.find((s) => s.capitulation && !positions.has(s.idx));
      if (capCand && positions.size < 2) {
        pendingTargets.push({ idx: capCand.idx, targetWeight: 0.15, engine: "CAPITULATION" });
      }
    } else {
      const topSet = new Set(scored.slice(0, topK).filter((s) => s.score > 0.2 && assets[s.idx].close[t] > assets[s.idx].ema50[t]).map((s) => s.idx));

      // Exit positions that dropped out of Top (topK + 3) hysteresis band on weekly rebalance
      if ((t - warmup) % 7 === 0) {
        const keepBand = new Set(scored.slice(0, topK + 3).map((s) => s.idx));
        for (const [idx, pos] of positions.entries()) {
          if (pos.engine === "MOMENTUM" && !keepBand.has(idx)) {
            pendingExits.add(idx);
          }
          if (pos.engine === "CAPITULATION" && assets[idx].ret7[t] > 0.05) {
            pendingExits.add(idx);
          }
        }

        // Inverse-ATR weights across Top-K leaders (max 45% per coin in Spot, 38% initial in Convexity to leave room for pyramiding)
        const selected = Array.from(topSet);
        if (selected.length > 0) {
          const invAtr = selected.map((idx) => {
            const atrPct = Math.max(0.02, assets[idx].atr14[t] / Math.max(1e-9, assets[idx].close[t]));
            return 1 / atrPct;
          });
          const sumInv = invAtr.reduce((a, b) => a + b, 0);
          const budget = mode === "ALPHA_MAX_CONVEXITY" ? 0.72 : 0.92;
          const capPerCoin = mode === "ALPHA_MAX_CONVEXITY" ? 0.36 : 0.48;
          selected.forEach((idx, k) => {
            const w = Math.min(capPerCoin, budget * (invAtr[k] / sumInv));
            pendingTargets.push({ idx, targetWeight: w, engine: "MOMENTUM" });
          });
        }
      }

      // Engine B: Squeeze breakout opportunistic entry (20% weight if slot available)
      const sqCand = scored.find((s) => s.squeezeBreakout && !positions.has(s.idx) && !topSet.has(s.idx));
      if (sqCand && positions.size < topK + 1) {
        pendingTargets.push({ idx: sqCand.idx, targetWeight: 0.2, engine: "SQUEEZE" });
      }
    }
  }

  return summarizeCurve({
    id: mode,
    name:
      mode === "ALPHA_MAX_CONVEXITY"
        ? `Alpha-Max Convexité (Top ${topK} + Pyramiding + Chandelier ATR)`
        : `Alpha-Max Spot Concentré (Top ${topK} Inverse-ATR + Chandelier)`,
    description:
      mode === "ALPHA_MAX_CONVEXITY"
        ? "3 moteurs consolidés (Momentum + Squeeze + Capitulation), 0 TP fixe, Chandelier Stop 3,5×ATR et pyramiding +0,5/+0,25 sur gagnants."
        : "Rotation Top-K concentrée pondérée inverse-ATR, filtre régime BTC + Breadth, 0 TP fixe, Chandelier Trailing Stop.",
    initialCapital,
    curve,
    tradesCount,
    winTrades,
    totalCosts,
  });
}

/**
 * Block-Bootstrap (14-day blocks preserving regime clustering) to compute honest P(reach target),
 * P(x10), P(-50%), P(-90%), and median terminal capital over a multi-year horizon.
 */
function runBlockBootstrap(params: {
  dailyReturns: number[];
  initialCapital: number;
  targetCapital: number;
  horizonYears: number;
  samples?: number;
  seed?: number;
}): BootstrapTargetStats {
  const { dailyReturns, initialCapital, targetCapital, horizonYears } = params;
  const samples = params.samples ?? 400;
  const blockDays = 14;
  const horizonDays = Math.round(horizonYears * 365);
  const rng = createSeededRng(params.seed ?? 20261211);

  if (dailyReturns.length < 30) {
    return {
      horizonYears,
      samples: 0,
      blockDays,
      initialCapital,
      targetCapital,
      pReachTargetPct: 0,
      pReach10xPct: 0,
      pLose50Pct: 0,
      pLose90Pct: 0,
      medianFinalCapital: initialCapital,
      p90FinalCapital: initialCapital,
      p10FinalCapital: initialCapital,
    };
  }

  const terminals: number[] = [];
  let hitTarget = 0;
  let hit10x = 0;
  let lose50 = 0;
  let lose90 = 0;

  for (let s = 0; s < samples; s++) {
    let eq = initialCapital;
    let d = 0;
    while (d < horizonDays) {
      const start = Math.floor(rng() * Math.max(1, dailyReturns.length - blockDays));
      for (let k = 0; k < blockDays && d < horizonDays; k++, d++) {
        eq *= Math.max(0.2, 1 + dailyReturns[start + k]);
      }
    }
    terminals.push(eq);
    if (eq >= targetCapital) hitTarget++;
    if (eq >= initialCapital * 10) hit10x++;
    if (eq <= initialCapital * 0.5) lose50++;
    if (eq <= initialCapital * 0.1) lose90++;
  }

  terminals.sort((a, b) => a - b);
  const q = (p: number) => terminals[Math.min(terminals.length - 1, Math.floor(terminals.length * p))] ?? initialCapital;

  return {
    horizonYears,
    samples,
    blockDays,
    initialCapital,
    targetCapital,
    pReachTargetPct: Number(((hitTarget / samples) * 100).toFixed(1)),
    pReach10xPct: Number(((hit10x / samples) * 100).toFixed(1)),
    pLose50Pct: Number(((lose50 / samples) * 100).toFixed(1)),
    pLose90Pct: Number(((lose90 / samples) * 100).toFixed(1)),
    medianFinalCapital: Number(q(0.5).toFixed(2)),
    p90FinalCapital: Number(q(0.9).toFixed(2)),
    p10FinalCapital: Number(q(0.1).toFixed(2)),
  };
}

/**
 * Full Multi-Crypto Alpha-Max Backtest + Live Leaderboard + Cost Stress (1x/2x/3x) + Honest Bootstrap.
 */
export function runAlphaMaxPortfolioBacktest(params: {
  assets: MultiAssetInput[];
  initialCapital?: number;
  targetCapital?: number;
  topK?: number;
  bootstrapYears?: number;
  seed?: number;
}): AlphaMaxReport {
  const initialCapital = Math.max(10, params.initialCapital ?? 100);
  const targetCapital = Math.max(initialCapital * 2, params.targetCapital ?? 8_000);
  const topK = Math.max(2, Math.min(5, params.topK ?? 3));
  const eligible = params.assets.filter((a) => a.bars.length >= 60);

  if (eligible.length < 2) {
    throw new Error("Il faut au moins 2 cryptos synchronisées (≥ 60 jours) pour lancer Alpha-Max Multi-Cryptos.");
  }

  // Union of dates sorted ascending (starting from BTC or earliest date with >= 2 assets)
  const dateCounts = new Map<string, number>();
  for (const a of eligible) {
    for (const b of a.bars) {
      dateCounts.set(b.openTime, (dateCounts.get(b.openTime) ?? 0) + 1);
    }
  }
  const dates = Array.from(dateCounts.entries())
    .filter(([, cnt]) => cnt >= 2)
    .map(([d]) => d)
    .sort();

  const warmup = Math.min(60, Math.max(30, Math.floor(dates.length * 0.12)));
  const feats = eligible.map((a) => precomputeAssetFeatures(a, dates));
  let btcIdx = feats.findIndex((f) => f.symbol === "BTC");
  if (btcIdx < 0) btcIdx = 0;

  // 1) Alpha-Max Spot + Convexity (1x costs)
  const spotRes = simulateAlphaMaxBook({
    mode: "ALPHA_MAX_SPOT",
    dates,
    warmup,
    assets: feats,
    btcIdx,
    initialCapital,
    topK,
    costMultiplier: 1,
  });
  const convexRes = simulateAlphaMaxBook({
    mode: "ALPHA_MAX_CONVEXITY",
    dates,
    warmup,
    assets: feats,
    btcIdx,
    initialCapital,
    topK,
    costMultiplier: 1,
  });

  // 2) Cost Stress Tests (2x and 3x costs on Convexity)
  const convex2x = simulateAlphaMaxBook({
    mode: "ALPHA_MAX_CONVEXITY",
    dates,
    warmup,
    assets: feats,
    btcIdx,
    initialCapital,
    topK,
    costMultiplier: 2,
  });
  const convex3x = simulateAlphaMaxBook({
    mode: "ALPHA_MAX_CONVEXITY",
    dates,
    warmup,
    assets: feats,
    btcIdx,
    initialCapital,
    topK,
    costMultiplier: 3,
  });

  // 3) Benchmark BTC Buy & Hold
  const btc = feats[btcIdx];
  let btcQty = 0;
  let btcPeak = initialCapital;
  const btcCurve: Array<{ date: string; value: number; drawdownPct: number }> = [];
  for (let t = warmup; t < dates.length; t++) {
    if (btcQty === 0 && btc.valid[t]) {
      btcQty = (initialCapital * (1 - 0.0018)) / btc.open[t];
    }
    const val = btcQty > 0 && btc.valid[t] ? btcQty * btc.close[t] : initialCapital;
    if (val > btcPeak) btcPeak = val;
    btcCurve.push({ date: dates[t], value: Number(val.toFixed(2)), drawdownPct: Number((((val - btcPeak) / btcPeak) * 100).toFixed(2)) });
  }
  const btcRes = summarizeCurve({
    id: "BTC_BUY_HOLD",
    name: "Bitcoin Buy & Hold (Référence)",
    description: "100 % BTC spot sans rotation ni filtre de régime.",
    initialCapital,
    curve: btcCurve,
    tradesCount: 1,
    winTrades: (btcCurve[btcCurve.length - 1]?.value ?? 0) > initialCapital ? 1 : 0,
    totalCosts: initialCapital * 0.0018,
  });

  // 4) Benchmark Equal-Weight 1/N across all active coins
  let ewEq = initialCapital;
  let ewPeak = initialCapital;
  const ewCurve: Array<{ date: string; value: number; drawdownPct: number }> = [];
  for (let t = warmup; t < dates.length; t++) {
    if (t > warmup) {
      let sumR = 0;
      let cnt = 0;
      for (const a of feats) {
        if (a.valid[t] && a.valid[t - 1]) {
          sumR += a.close[t] / a.close[t - 1] - 1;
          cnt++;
        }
      }
      if (cnt > 0) ewEq *= Math.max(0.2, 1 + sumR / cnt);
    }
    if (ewEq > ewPeak) ewPeak = ewEq;
    ewCurve.push({ date: dates[t], value: Number(ewEq.toFixed(2)), drawdownPct: Number((((ewEq - ewPeak) / ewPeak) * 100).toFixed(2)) });
  }
  const ewRes = summarizeCurve({
    id: "EQUAL_WEIGHT_1N",
    name: `Panier Équipondéré 1/${feats.length} (Naïf)`,
    description: "Diversification égale sur tout l'univers sans sélection des leaders.",
    initialCapital,
    curve: ewCurve,
    tradesCount: feats.length,
    winTrades: (ewCurve[ewCurve.length - 1]?.value ?? 0) > initialCapital ? feats.length : 0,
    totalCosts: initialCapital * 0.002,
  });

  // 5) Block-Bootstrap on best Alpha-Max daily returns
  const dailyRets: number[] = [];
  for (let i = 1; i < convexRes.equityCurve.length; i++) {
    const prev = convexRes.equityCurve[i - 1].value;
    if (prev > 0) dailyRets.push((convexRes.equityCurve[i].value - prev) / prev);
  }
  const bootstrap = runBlockBootstrap({
    dailyReturns: dailyRets,
    initialCapital,
    targetCapital,
    horizonYears: params.bootstrapYears ?? 2,
    samples: 400,
    seed: params.seed ?? 20261211,
  });

  // 6) Live Today's Signals & Regime
  const lastT = dates.length - 1;
  const btcAboveEma50 = btc.valid[lastT] ? btc.close[lastT] > btc.ema50[lastT] : false;
  const activeToday = feats.map((f, i) => ({ f, i })).filter(({ f }) => f.valid[lastT] && f.ema50[lastT] > 0);
  const breadthToday =
    activeToday.length > 0
      ? (activeToday.filter(({ f }) => f.close[lastT] > f.ema50[lastT]).length / activeToday.length) * 100
      : 0;
  const attackModeActive = btcAboveEma50 && breadthToday >= 48;

  const zr30 = zScores(activeToday.map(({ f }) => f.ret30[lastT] / Math.max(0.01, f.vol30[lastT])));
  const zr14 = zScores(activeToday.map(({ f }) => f.ret14[lastT] / Math.max(0.01, f.vol14[lastT])));
  const zAcc = zScores(activeToday.map(({ f }) => f.ret7[lastT] - (f.ret30[lastT] * 7) / 30));
  const zCont = zScores(activeToday.map(({ f }) => f.continuity[lastT]));
  const zVol = zScores(activeToday.map(({ f }) => f.volZ[lastT]));
  const zFund = zScores(activeToday.map(({ f }) => f.fundingRate));

  const rawSignals = activeToday.map(({ f }, idx) => {
    const score =
      0.3 * zr30[idx] +
      0.2 * zr14[idx] +
      0.2 * zAcc[idx] +
      0.15 * zCont[idx] +
      0.1 * zVol[idx] -
      0.15 * zFund[idx];
    const atrPct = (f.atr14[lastT] / Math.max(1e-9, f.close[lastT])) * 100;
    const squeezeBreakout =
      f.squeeze[lastT] === 1 && f.high20[lastT] > 0 && f.close[lastT] > f.high20[lastT] && f.volZ[lastT] >= 1.5;
    const capitulationSignal =
      Boolean(btc.valid[lastT]) && f.ret7[lastT] - btc.ret7[lastT] < -0.18 && f.volZ[lastT] >= 1.5;

    return {
      assetKey: f.assetKey,
      symbol: f.symbol,
      name: f.name,
      sector: f.sector,
      lastPriceUsd: Number(f.close[lastT].toPrecision(6)),
      ret7dPct: Number((f.ret7[lastT] * 100).toFixed(1)),
      ret30dPct: Number((f.ret30[lastT] * 100).toFixed(1)),
      atr14Pct: Number(atrPct.toFixed(1)),
      momentumScore: Number(score.toFixed(2)),
      squeezeBreakout,
      capitulationSignal,
      engineTag: (squeezeBreakout ? "SQUEEZE" : capitulationSignal ? "CAPITULATION" : "WATCH") as TodayCryptoSignal["engineTag"],
      chandelierStopUsd: Number(Math.max(0, f.close[lastT] - 3.5 * f.atr14[lastT]).toPrecision(6)),
      recommendedWeightPct: 0,
      fundingRate: f.fundingRate,
    };
  });

  rawSignals.sort((a, b) => b.momentumScore - a.momentumScore);
  if (attackModeActive) {
    const leaders = rawSignals.slice(0, topK).filter((s) => s.momentumScore > 0.1);
    const sumInv = leaders.reduce((acc, s) => acc + 1 / Math.max(2, s.atr14Pct), 0);
    for (const l of leaders) {
      l.engineTag = "MOMENTUM";
      l.recommendedWeightPct = Number(Math.min(45, (90 * (1 / Math.max(2, l.atr14Pct))) / Math.max(1e-9, sumInv)).toFixed(1));
    }
  }

  const inputHash = crypto
    .createHash("sha256")
    .update(feats.map((f) => `${f.assetKey}:${f.close[lastT]}:${f.byDate.size}`).join("|"))
    .digest("hex");

  const manifestHash = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        engineVersion: SCIENCE_ENGINE_VERSION,
        periodStart: dates[warmup],
        periodEnd: dates[lastT],
        universeCount: feats.length,
        topK,
        initialCapital,
        targetCapital,
        inputHash,
      })
    )
    .digest("hex");

  return {
    periodStart: dates[warmup] ?? "",
    periodEnd: dates[lastT] ?? "",
    totalDays: Math.max(0, dates.length - warmup),
    universeCount: feats.length,
    topK,
    initialCapital,
    targetCapital,
    regimeToday: {
      btcAboveEma50,
      breadthAboveEma50Pct: Number(breadthToday.toFixed(1)),
      attackModeActive,
      summary: attackModeActive
        ? `MODE ATTAQUE ACTIF : BTC > EMA50 et ${breadthToday.toFixed(0)} % des cryptos sont en tendance haussière → Rotation Top ${topK} engagée.`
        : `MODE CASH DÉFENSIF : ${!btcAboveEma50 ? "BTC sous EMA50" : `Breadth faible (${breadthToday.toFixed(0)} %)`} → le capital attend en cash pour éviter les crashes -70 %.`,
    },
    portfolios: [convexRes, spotRes, btcRes, ewRes],
    costStress: {
      x1Final: convexRes.finalCapital,
      x2Final: convex2x.finalCapital,
      x3Final: convex3x.finalCapital,
      survives2xCosts: convex2x.finalCapital > btcRes.finalCapital,
    },
    bootstrap,
    todaySignals: rawSignals,
    manifestHash,
    warnings: [
      "Biais de survivant partiel : l'univers actuel ne contient pas les cryptos disparues/delistées des cycles passés — les rendements historiques sont donc une borne haute optimiste.",
      "Objectif ×80 (100 € → 8 000 €) : mathématiquement un événement de queue de distribution (voir P(atteindre objectif) par block-bootstrap ci-dessous), jamais une garantie.",
    ],
  };
}
