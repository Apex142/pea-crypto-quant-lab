import { OHLCVBar } from "../data/market";
import { addFullCommonSessions, isFullCommonSession } from "./schedule";

export interface FanPoint {
  date: string;
  historical: number | null;
  p10: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p90: number | null;
}

export interface IntraMonthAnalysis {
  ticker: string;
  currentPrice: number;
  drawdownFrom52wHighPct: number; // e.g. -0.042 = -4.2%
  rsi2: number;
  ema10: number;
  ema20: number;
  bbUpper20: number;
  atr14: number;
  ewmaVolAnnualized: number;
  deadlineIso: string;
  sessionsRemainingInMonth: number;
  signal: "BUY_NOW" | "WAIT_INTRA_MONTH" | "DEADLINE_FORCED";
  headline: string;
  explanation: string;
  limitAnalysis: {
    targetLimitPrice: number;
    discountPct: number;
    hitProbability: number; // 0..1
    avgGainIfHitPct: number; // positive = cheaper than buying now
    avgExtraCostIfMissedPct: number; // positive = more expensive at deadline
    expectedNetEdgePct: number; // hitProb * avgGain - (1-hitProb) * avgExtraCost
  };
  ablationVsDay1: {
    monthsTested: number;
    day1FinalEur: number;
    timedFinalEur: number;
    avgBpsEdge: number;
    medianBpsEdge: number;
    winRate: number;
    worstRegretPct: number;
    beatsDay1Net: boolean;
  };
  fanChart: FanPoint[];
}

/**
 * Computes exact calendar deadline inside the deposit month:
 * Deadline = min(last full common session of month, D0 + 14 full common sessions)
 */
export function computeIntraMonthDeadline(d0Iso: string): {
  deadlineIso: string;
  sessionsRemaining: number;
} {
  const [y, m] = d0Iso.split("-").map(Number);
  // Last calendar day of month (y, m)
  const lastCal = new Date(Date.UTC(y, m, 0));
  while (!isFullCommonSession(lastCal.toISOString().slice(0, 10)).ok) {
    lastCal.setUTCDate(lastCal.getUTCDate() - 1);
  }
  const lastOfMonthIso = lastCal.toISOString().slice(0, 10);
  const plus14Iso = addFullCommonSessions(d0Iso, 14);
  const deadlineIso = lastOfMonthIso < plus14Iso ? lastOfMonthIso : plus14Iso;

  // Count full common sessions between d0Iso and deadlineIso
  let count = 0;
  let cur = d0Iso;
  while (cur < deadlineIso && count < 30) {
    cur = addFullCommonSessions(cur, 1);
    if (cur <= deadlineIso) count++;
  }

  return { deadlineIso, sessionsRemaining: count };
}

function computeEma(values: number[], period: number): number[] {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeRsi(closes: number[], period: number): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / period / (losses / period);
  return 100 - 100 / (1 + rs);
}

function computeAtr14(bars: OHLCVBar[]): number {
  if (bars.length < 15) return bars.length ? bars[bars.length - 1].close * 0.015 : 0;
  let sum = 0;
  for (let i = bars.length - 14; i < bars.length; i++) {
    const h = bars[i].high;
    const l = bars[i].low;
    const pc = bars[i - 1].close;
    const tr = Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    sum += tr;
  }
  return sum / 14;
}

// Deterministic Mulberry32 PRNG for 100% reproducible bootstrap cones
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

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  return sorted[base + 1] !== undefined
    ? sorted[base] + rest * (sorted[base + 1] - sorted[base])
    : sorted[base];
}

/**
 * Full V6.3 Intra-Month Analysis:
 * - EWMA (lambda=0.94) + Standardized-Residual Block Bootstrap (500 paths, 20 future sessions)
 * - Exact Barrier-Hit Probability & Expected Net Edge vs Buy Now
 * - Strict Calendar Deadline inside the month
 * - Historical Ablation Backtest (Day 1 vs Intra-Month Timing)
 */
export function analyzeIntraMonth(
  ticker: string,
  bars: OHLCVBar[],
  todayIso: string
): IntraMonthAnalysis | null {
  if (bars.length < 60) return null;

  const closes = bars.map((b) => b.close);
  const currentPrice = closes[closes.length - 1];
  const last252 = closes.slice(-252);
  const high52w = Math.max(...last252);
  const drawdownFrom52wHighPct = (currentPrice - high52w) / high52w;

  const ema10Arr = computeEma(closes, 10);
  const ema20Arr = computeEma(closes, 20);
  const ema10 = ema10Arr[ema10Arr.length - 1];
  const ema20 = ema20Arr[ema20Arr.length - 1];
  const rsi2 = computeRsi(closes, 2);
  const atr14 = computeAtr14(bars);

  // Bollinger Upper (20, 2)
  const last20 = closes.slice(-20);
  const mean20 = last20.reduce((a, b) => a + b, 0) / 20;
  const std20 = Math.sqrt(last20.reduce((acc, x) => acc + Math.pow(x - mean20, 2), 0) / 19);
  const bbUpper20 = mean20 + 2 * std20;

  // Compute daily log returns & EWMA volatility (lambda = 0.94)
  const lambda = 0.94;
  const logRets: number[] = [];
  const ewmaVars: number[] = [];
  let varCur = 0.00015;
  for (let i = 1; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    logRets.push(r);
    varCur = lambda * varCur + (1 - lambda) * r * r;
    ewmaVars.push(varCur);
  }
  const currentEwmaVar = ewmaVars[ewmaVars.length - 1];
  const ewmaVolAnnualized = Math.sqrt(252 * currentEwmaVar);

  // Standardized residuals z_t = r_t / sigma_t
  const stdResiduals: number[] = [];
  for (let i = 20; i < logRets.length; i++) {
    const sig = Math.sqrt(Math.max(1e-8, ewmaVars[i - 1]));
    const z = Math.max(-4.5, Math.min(4.5, logRets[i] / sig));
    stdResiduals.push(z);
  }

  // Deadline inside current month
  const { deadlineIso, sessionsRemaining } = computeIntraMonthDeadline(todayIso);
  const horizonSessions = 20;
  const barrierHorizon = Math.max(1, Math.min(horizonSessions, sessionsRemaining || 5));

  // Target limit price strictly BELOW currentPrice (Codex Verrou 1!)
  const candidateLimit = Math.max(ema10, currentPrice - 0.5 * atr14);
  const targetLimitPrice = Number(Math.min(currentPrice * 0.992, candidateLimit).toFixed(3));
  const discountPct = (currentPrice - targetLimitPrice) / currentPrice;

  // 500 deterministic seeded paths using block bootstrap (block size = 3) on standardized residuals + forward EWMA
  const numPaths = 500;
  const blockSize = 3;
  const rand = mulberry32(4262026 + ticker.length * 997);
  const pathValuesByDay: number[][] = Array.from({ length: horizonSessions }, () => []);

  let hitCount = 0;
  let sumGainIfHit = 0;
  let sumExtraCostIfMissed = 0;
  let missedCount = 0;

  for (let p = 0; p < numPaths; p++) {
    let price = currentPrice;
    let simVar = currentEwmaVar;
    let hitBeforeDeadline = false;

    for (let day = 0; day < horizonSessions; day += blockSize) {
      const startIdx = Math.floor(rand() * Math.max(1, stdResiduals.length - blockSize));
      for (let b = 0; b < blockSize && day + b < horizonSessions; b++) {
        const z = stdResiduals[startIdx + b] ?? 0;
        const sigma = Math.sqrt(simVar);
        const r = z * sigma;
        price = price * Math.exp(r);
        simVar = lambda * simVar + (1 - lambda) * r * r;
        const stepIdx = day + b;
        pathValuesByDay[stepIdx].push(price);

        if (stepIdx < barrierHorizon && !hitBeforeDeadline && price <= targetLimitPrice) {
          hitBeforeDeadline = true;
        }
        if (stepIdx === barrierHorizon - 1) {
          if (hitBeforeDeadline) {
            hitCount++;
            sumGainIfHit += (currentPrice - targetLimitPrice) / currentPrice;
          } else {
            missedCount++;
            sumExtraCostIfMissed += (price - currentPrice) / currentPrice;
          }
        }
      }
    }
  }

  const hitProbability = hitCount / numPaths;
  const avgGainIfHitPct = hitCount > 0 ? sumGainIfHit / hitCount : 0;
  const avgExtraCostIfMissedPct = missedCount > 0 ? sumExtraCostIfMissed / missedCount : 0;
  const expectedNetEdgePct = hitProbability * avgGainIfHitPct - (1 - hitProbability) * avgExtraCostIfMissedPct;

  // Build Fan Chart (last 30 real sessions + 20 future probabilistic sessions)
  const fanChart: FanPoint[] = [];
  const histSlice = bars.slice(-30);
  for (let i = 0; i < histSlice.length; i++) {
    const isLast = i === histSlice.length - 1;
    const val = Number(histSlice[i].close.toFixed(3));
    fanChart.push({
      date: histSlice[i].date,
      historical: val,
      p10: isLast ? val : null,
      p25: isLast ? val : null,
      p50: isLast ? val : null,
      p75: isLast ? val : null,
      p90: isLast ? val : null,
    });
  }

  let futureDate = histSlice[histSlice.length - 1].date;
  for (let day = 0; day < horizonSessions; day++) {
    futureDate = addFullCommonSessions(futureDate, 1);
    const sorted = [...pathValuesByDay[day]].sort((a, b) => a - b);
    fanChart.push({
      date: futureDate,
      historical: null,
      p10: Number(quantile(sorted, 0.1).toFixed(3)),
      p25: Number(quantile(sorted, 0.25).toFixed(3)),
      p50: Number(quantile(sorted, 0.5).toFixed(3)),
      p75: Number(quantile(sorted, 0.75).toFixed(3)),
      p90: Number(quantile(sorted, 0.9).toFixed(3)),
    });
  }

  // Historical Intra-Month Ablation Backtest (Day 1 vs RSI2/BB Wait + Limit + End-of-Month Deadline)
  const ablationVsDay1 = runIntraMonthAblation(bars);

  // Exhaustive priority rule (Codex Verrou 1)
  const isOverbought = rsi2 >= 80 || currentPrice > bbUpper20;
  let signal: "BUY_NOW" | "WAIT_INTRA_MONTH" | "DEADLINE_FORCED";
  let headline: string;
  let explanation: string;

  if (sessionsRemaining <= 0) {
    signal = "DEADLINE_FORCED";
    headline = "DEADLINE ATTEINTE — ACHAT OBLIGATOIRE AUJOURD'HUI";
    explanation = `Dernière séance commune du mois (${deadlineIso}) : l'investissement est exécuté pour respecter la règle 100 % investi dans le mois.`;
  } else if (isOverbought && expectedNetEdgePct > 0.001 && ablationVsDay1.beatsDay1Net) {
    signal = "WAIT_INTRA_MONTH";
    headline = `ATTENTE COURTE INTRA-MOIS (LIMITE ${targetLimitPrice.toFixed(2)} € • DEADLINE ${deadlineIso})`;
    explanation = `Prix tendu court terme (RSI(2)=${rsi2.toFixed(0)}). Ordre limite conseillé à ${targetLimitPrice.toFixed(2)} € (proba ${(hitProbability * 100).toFixed(0)} % avant le ${deadlineIso}). Si non touché, achat forcé le ${deadlineIso}.`;
  } else {
    signal = "BUY_NOW";
    headline = "GO — ACHAT DÈS LA PROCHAINE SÉANCE PLEINE (PAS D'ATTENTE)";
    explanation = !isOverbought
      ? `Pas de surchauffe court terme (RSI(2)=${rsi2.toFixed(0)}, drawdown 1 an ${(drawdownFrom52wHighPct * 100).toFixed(1)} %). Acheter dès la prochaine séance pleine évite le coût d'opportunité.`
      : `Surchauffe courte (RSI(2)=${rsi2.toFixed(0)}), mais l'espérance nette de l'attente (${(expectedNetEdgePct * 100).toFixed(2)} %) ou l'ablation historique ne justifie pas de décaler l'achat : Jour 1 reste optimal.`;
  }

  return {
    ticker,
    currentPrice: Number(currentPrice.toFixed(3)),
    drawdownFrom52wHighPct,
    rsi2: Number(rsi2.toFixed(1)),
    ema10: Number(ema10.toFixed(3)),
    ema20: Number(ema20.toFixed(3)),
    bbUpper20: Number(bbUpper20.toFixed(3)),
    atr14: Number(atr14.toFixed(3)),
    ewmaVolAnnualized,
    deadlineIso,
    sessionsRemainingInMonth: sessionsRemaining,
    signal,
    headline,
    explanation,
    limitAnalysis: {
      targetLimitPrice,
      discountPct,
      hitProbability,
      avgGainIfHitPct,
      avgExtraCostIfMissedPct,
      expectedNetEdgePct,
    },
    ablationVsDay1,
    fanChart,
  };
}

function runIntraMonthAblation(bars: OHLCVBar[]): IntraMonthAnalysis["ablationVsDay1"] {
  // Group bars by YYYY-MM
  const byMonth = new Map<string, number[]>();
  for (let i = 25; i < bars.length; i++) {
    const ym = bars[i].date.slice(0, 7);
    const list = byMonth.get(ym) ?? [];
    list.push(i);
    byMonth.set(ym, list);
  }

  const closes = bars.map((b) => b.close);
  const ema10Arr = computeEma(closes, 10);

  let day1Shares = 0;
  let timedShares = 0;
  const monthlyBudget = 300;
  const bpsEdges: number[] = [];
  let wins = 0;
  let worstRegretPct = 0;

  for (const [, indices] of byMonth) {
    if (indices.length < 5) continue;
    const d0 = indices[0];
    const deadlineIdx = indices[Math.min(indices.length - 1, 14)];
    const day1Price = bars[d0].close * 1.001; // conservative ask spread

    // Check Day 1 overbought condition using ONLY info <= d0 (strictly causal)
    const slice = closes.slice(0, d0 + 1);
    const rsi2 = computeRsi(slice, 2);
    const last20 = slice.slice(-20);
    const m20 = last20.reduce((a, b) => a + b, 0) / 20;
    const s20 = Math.sqrt(last20.reduce((acc, x) => acc + Math.pow(x - m20, 2), 0) / 19);
    const bbUp = m20 + 2 * s20;

    let timedExecPrice = day1Price;
    if (rsi2 >= 80 || bars[d0].close > bbUp) {
      const atr = computeAtr14(bars.slice(0, d0 + 1));
      const limitPrice = Math.min(bars[d0].close * 0.992, Math.max(ema10Arr[d0], bars[d0].close - 0.5 * atr));
      let filled = false;
      for (let k = d0 + 1; k <= deadlineIdx; k++) {
        // Conservative fill: low must strictly cross below limitPrice
        if (bars[k].low < limitPrice) {
          timedExecPrice = limitPrice;
          filled = true;
          break;
        }
      }
      if (!filled) {
        timedExecPrice = bars[deadlineIdx].close * 1.001; // forced buy at deadline
      }
    }

    day1Shares += monthlyBudget / day1Price;
    timedShares += monthlyBudget / timedExecPrice;

    const edgePct = (day1Price - timedExecPrice) / day1Price;
    bpsEdges.push(edgePct * 10000);
    if (timedExecPrice < day1Price) wins++;
    if (edgePct < worstRegretPct) worstRegretPct = edgePct;
  }

  const lastClose = closes[closes.length - 1];
  const day1FinalEur = Number((day1Shares * lastClose).toFixed(2));
  const timedFinalEur = Number((timedShares * lastClose).toFixed(2));
  const sortedBps = [...bpsEdges].sort((a, b) => a - b);
  const avgBpsEdge = bpsEdges.length ? bpsEdges.reduce((a, b) => a + b, 0) / bpsEdges.length : 0;
  const medianBpsEdge = sortedBps.length ? quantile(sortedBps, 0.5) : 0;

  return {
    monthsTested: bpsEdges.length,
    day1FinalEur,
    timedFinalEur,
    avgBpsEdge: Number(avgBpsEdge.toFixed(1)),
    medianBpsEdge: Number(medianBpsEdge.toFixed(1)),
    winRate: bpsEdges.length ? wins / bpsEdges.length : 0,
    worstRegretPct: Number((worstRegretPct * 100).toFixed(2)),
    beatsDay1Net: timedFinalEur > day1FinalEur,
  };
}
