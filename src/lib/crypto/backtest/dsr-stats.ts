export interface DailyOhlcvBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MultiYearScenarioMetrics {
  costMultiplier: number;
  perSideCostPct: number;
  totalReturnPct: number;
  cagrPct: number;
  maxDrawdownPct: number;
  sharpeAnn: number;
  sortinoAnn: number;
  deflatedSharpeProb: number; // Bailey & Lopez de Prado DSR probability in [0, 1]
  bootstrapDailyLcb95Pct: number; // 95% block-bootstrap lower confidence bound of daily net return
  tradesExecuted: number;
  winRatePct: number;
  profitFactor: number;
  passesInstitutionalGate: boolean;
}

function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z >= 0 ? 1 - p : p;
}

/**
 * Bailey & Lopez de Prado Deflated Sharpe Ratio (DSR):
 * Corrects Sharpe for non-normal skew/kurtosis AND multiple-testing selection bias (nTrials).
 */
export function computeDeflatedSharpeRatio(dailyRets: number[], nTrials = 12): number {
  const n = dailyRets.length;
  if (n < 30) return 0.5;
  const mean = dailyRets.reduce((a, b) => a + b, 0) / n;
  const variance = dailyRets.reduce((a, r) => a + (r - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  if (std <= 1e-9) return 0.5;
  const sr = mean / std;

  let m3 = 0;
  let m4 = 0;
  for (const r of dailyRets) {
    const z = (r - mean) / std;
    m3 += z ** 3;
    m4 += z ** 4;
  }
  const skew = m3 / n;
  const kurt = m4 / n;
  const sr0 = Math.sqrt(2 * Math.log(Math.max(2, nTrials))) / Math.sqrt(n);
  const denom = Math.sqrt(Math.max(1e-6, (1 - skew * sr + ((kurt - 1) / 4) * sr * sr) / (n - 1)));
  return Number(normalCdf((sr - sr0) / denom).toFixed(4));
}

export function blockBootstrapLcb95(dailyRets: number[], blockLen = 10, resamples = 200): number {
  const n = dailyRets.length;
  if (n < blockLen * 2) return -1;
  const nBlocks = Math.ceil(n / blockLen);
  let seed = 987654321;
  const nextInt = (max: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % max;
  };
  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    let count = 0;
    for (let b = 0; b < nBlocks; b++) {
      const start = nextInt(n - blockLen + 1);
      for (let k = 0; k < blockLen && count < n; k++) {
        sum += dailyRets[start + k];
        count++;
      }
    }
    means.push((sum / Math.max(1, count)) * 100);
  }
  means.sort((a, b) => a - b);
  return Number(means[Math.floor(resamples * 0.05)].toFixed(4));
}

export function buildScenarioMetrics(params: {
  costMultiplier: number;
  perSideCost: number;
  finalEq: number;
  maxDd: number;
  dailyRets: number[];
  trades: number;
  wins: number;
  grossWin: number;
  grossLoss: number;
}): MultiYearScenarioMetrics {
  const { costMultiplier, perSideCost, finalEq, maxDd, dailyRets, trades, wins, grossWin, grossLoss } = params;
  const totalRetPct = ((finalEq - 1000) / 1000) * 100;
  const years = Math.max(0.25, dailyRets.length / 365);
  const cagrPct = (Math.pow(Math.max(0.01, finalEq / 1000), 1 / years) - 1) * 100;
  const meanD = dailyRets.reduce((a, b) => a + b, 0) / Math.max(1, dailyRets.length);
  const stdD = Math.sqrt(dailyRets.reduce((a, r) => a + (r - meanD) ** 2, 0) / Math.max(1, dailyRets.length));
  const downD = Math.sqrt(dailyRets.reduce((a, r) => a + (r < 0 ? r * r : 0), 0) / Math.max(1, dailyRets.length));
  const sharpeAnn = stdD > 1e-9 ? (meanD / stdD) * Math.sqrt(365) : 0;
  const sortinoAnn = downD > 1e-9 ? (meanD / downD) * Math.sqrt(365) : 0;
  const dsr = computeDeflatedSharpeRatio(dailyRets, 12);
  const lcb95 = blockBootstrapLcb95(dailyRets, 10, 200);
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 9.99 : 0;

  const activeDays = dailyRets.filter((r) => Math.abs(r) > 1e-12).length;
  const winDenom = activeDays > 0 ? activeDays : trades;
  const winRatePct = winDenom > 0 ? Number(Math.min(100, (wins / winDenom) * 100).toFixed(1)) : 0;

  return {
    costMultiplier,
    perSideCostPct: Number((perSideCost * 100).toFixed(2)),
    totalReturnPct: Number(totalRetPct.toFixed(2)),
    cagrPct: Number(cagrPct.toFixed(2)),
    maxDrawdownPct: Number((-maxDd).toFixed(2)),
    sharpeAnn: Number(sharpeAnn.toFixed(2)),
    sortinoAnn: Number(sortinoAnn.toFixed(2)),
    deflatedSharpeProb: dsr,
    bootstrapDailyLcb95Pct: lcb95,
    tradesExecuted: trades,
    winRatePct,
    profitFactor: Number(pf.toFixed(2)),
    passesInstitutionalGate: dailyRets.length >= 365 && totalRetPct > 0 && sharpeAnn >= 0.8 && dsr >= 0.85 && pf >= 1.25 && lcb95 > 0,
  };
}

export function computeEqualWeightBenchmark(
  seriesBySym: Map<string, DailyOhlcvBar[]>,
  dates: string[],
  startIdx = 55
): { returnPct: number; maxDrawdownPct: number } {
  const syms = Array.from(seriesBySym.keys());
  const byDate = new Map<string, Map<string, DailyOhlcvBar>>();
  for (const [s, bars] of seriesBySym) byDate.set(s, new Map(bars.map((b) => [b.date, b])));

  let bhMaxDd = 0;
  let bhPeak = 1;
  let bhFinal = 1;
  // Fixed initial capital sleeves: unlisted assets keep their own cash reserve. A new
  // listing can never dilute existing holdings or manufacture a change in portfolio NAV.
  if (!syms.length || startIdx >= dates.length) return { returnPct: 0, maxDrawdownPct: 0 };
  const sleeve = 1 / syms.length;
  const qty = new Map<string, number>();
  const markedValue = new Map(syms.map((s) => [s, sleeve]));

  for (let i = startIdx; i < dates.length; i++) {
    const d = dates[i];
    for (const s of syms) {
      const b = byDate.get(s)?.get(d);
      if (!b || b.close <= 0) continue;
      if (!qty.has(s)) {
        const entry = i === startIdx ? b.close : b.open;
        if (!(entry > 0)) continue;
        qty.set(s, sleeve / entry);
      }
      markedValue.set(s, qty.get(s)! * b.close);
    }
    const nav = [...markedValue.values()].reduce((a, b) => a + b, 0);
    bhFinal = nav;
    if (nav > bhPeak) bhPeak = nav;
    const dd = ((bhPeak - nav) / bhPeak) * 100;
    if (dd > bhMaxDd) bhMaxDd = dd;
  }
  return { returnPct: Number(((bhFinal - 1) * 100).toFixed(2)), maxDrawdownPct: Number((-bhMaxDd).toFixed(2)) };
}
