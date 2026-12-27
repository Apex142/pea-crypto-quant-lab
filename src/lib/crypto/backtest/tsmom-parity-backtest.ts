import {
  computeTsmomTargetAllocation,
  TSMOM_POLICY_PROFILES,
  type TsmomPolicyProfile,
  type TsmomPolicyProfileId,
} from "../quant/tsmom-live-policy";
import { buildScenarioMetrics, type DailyOhlcvBar, type MultiYearScenarioMetrics } from "./dsr-stats";

export interface ParityProfileBacktestReport {
  profileId: TsmomPolicyProfileId;
  label: string;
  targetAnnVolPct: number;
  realizedAnnVol1xPct: number;
  turnoverAnnualized1x: number;
  normal1x: MultiYearScenarioMetrics;
  stressed2x: MultiYearScenarioMetrics;
  recommendedForLive: boolean;
}

/**
 * Exact Causal Multi-Year Backtester calling the IDENTICAL `computeTsmomTargetAllocation`
 * function used in live trading, priced at 1x (0.20% OKX Taker + 0.05% spread) and 2x (0.50%/side) costs.
 */
export function runOkxParityScenario(
  seriesBySym: Map<string, DailyOhlcvBar[]>,
  dates: string[],
  profile: TsmomPolicyProfile,
  costMultiplier: number,
  initialEquityUsd = 1000
): { metrics: MultiYearScenarioMetrics; realizedAnnVolPct: number; turnoverAnnualized: number } {
  const perSideCost = ((profile.perSideFeeBps + 5) / 10_000) * costMultiplier; // 25 bps/side at 1x, 50 bps/side at 2x
  const syms = Array.from(seriesBySym.keys());
  const warmup = Math.max(...profile.horizons) + 5;

  const byDate = new Map<string, Map<string, DailyOhlcvBar>>();
  const idxByDate = new Map<string, Map<string, number>>();
  const closesBySym = new Map<string, number[]>();
  for (const [sym, bars] of seriesBySym) {
    const bm = new Map<string, DailyOhlcvBar>();
    const im = new Map<string, number>();
    bars.forEach((b, k) => {
      bm.set(b.date, b);
      im.set(b.date, k);
    });
    byDate.set(sym, bm);
    idxByDate.set(sym, im);
    closesBySym.set(sym, bars.map((b) => b.close));
  }

  let eq = initialEquityUsd;
  let peak = initialEquityUsd;
  let maxDd = 0;
  let trades = 0;
  let wins = 0;
  let grossWin = 0;
  let grossLoss = 0;
  let totalTurnover = 0;
  let weights = new Map<string, number>();
  let unscaledWeights = new Map<string, number>();
  let ewmaUnscaledVar = (0.22 / Math.sqrt(365)) ** 2;
  const lambda = Math.exp(-Math.log(2) / 30);
  const dailyRets: number[] = [];

  for (let i = warmup; i < dates.length - 1; i++) {
    const d = dates[i];
    const dNext = dates[i + 1];
    const endIdxBySym = new Map<string, number>();
    for (const s of syms) {
      const idx = idxByDate.get(s)?.get(d);
      if (idx !== undefined && idx >= warmup) endIdxBySym.set(s, idx);
    }

    const laggedAnnVol = Math.sqrt(Math.max(1e-10, ewmaUnscaledVar) * 365);
    const step = computeTsmomTargetAllocation({
      profile,
      closesBySym,
      endIdxBySym,
      currentWeights: weights,
      laggedUnscaledAnnVol: laggedAnnVol,
      equityUsd: eq,
      minOrderUsd: initialEquityUsd * 0.05, // 5% floor = $5 on $100 account
    });

    let costFrac = 0;
    let ovnPortRet = 0;
    let intraPortRet = 0;
    let uOvnPortRet = 0;
    let uIntraPortRet = 0;

    for (const s of syms) {
      const curBar = byDate.get(s)?.get(d);
      const nextBar = byDate.get(s)?.get(dNext);
      if (!curBar || !nextBar || curBar.close <= 0 || nextBar.open <= 0) continue;
      const prevW = weights.get(s) ?? 0;
      const newW = step.targetWeights.get(s) ?? 0;
      const prevU = unscaledWeights.get(s) ?? 0;
      const nextU = step.unscaledWeights.get(s) ?? 0;

      const delta = Math.abs(newW - prevW);
      if (delta > 1e-6) {
        costFrac += delta * perSideCost;
        totalTurnover += delta;
        trades++;
      }
      const ovnRet = (nextBar.open - curBar.close) / curBar.close;
      const intraRet = (nextBar.close - nextBar.open) / nextBar.open;
      ovnPortRet += prevW * ovnRet;
      intraPortRet += newW * intraRet;
      uOvnPortRet += prevU * ovnRet;
      uIntraPortRet += nextU * intraRet;
    }

    weights = step.targetWeights;
    unscaledWeights = step.unscaledWeights;
    const unscaledDayRet = (1 + uOvnPortRet) * (1 + uIntraPortRet) - 1;
    ewmaUnscaledVar = lambda * ewmaUnscaledVar + (1 - lambda) * (unscaledDayRet * unscaledDayRet);

    const netDayRet = (1 + ovnPortRet - costFrac) * (1 + intraPortRet) - 1;
    const pnlUsd = eq * netDayRet;
    if (pnlUsd > 0) { wins++; grossWin += pnlUsd; } else if (pnlUsd < 0) { grossLoss += Math.abs(pnlUsd); }
    eq *= 1 + netDayRet;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    dailyRets.push(netDayRet);
  }

  const meanR = dailyRets.reduce((a, b) => a + b, 0) / Math.max(1, dailyRets.length);
  const variance = dailyRets.reduce((a, r) => a + (r - meanR) ** 2, 0) / Math.max(1, dailyRets.length - 1);
  const realizedAnnVolPct = Number((Math.sqrt(Math.max(0, variance) * 365) * 100).toFixed(1));
  const years = Math.max(0.1, dailyRets.length / 365);
  const turnoverAnnualized = Number((totalTurnover / years).toFixed(1));
  const metrics = buildScenarioMetrics({ costMultiplier, perSideCost, finalEq: eq, maxDd, dailyRets, trades, wins, grossWin, grossLoss });
  return { metrics, realizedAnnVolPct, turnoverAnnualized };
}

export function comparePrudentVsDynamiqueOkxParity(
  seriesBySym: Map<string, DailyOhlcvBar[]>
): ParityProfileBacktestReport[] {
  const dateSet = new Set<string>();
  for (const bars of seriesBySym.values()) for (const b of bars) dateSet.add(b.date);
  const dates = Array.from(dateSet).sort();

  return (["PRUDENT_14", "DYNAMIQUE_35"] as const).map((id) => {
    const profile = TSMOM_POLICY_PROFILES[id];
    const r1 = runOkxParityScenario(seriesBySym, dates, profile, 1.0, 1000);
    const r2 = runOkxParityScenario(seriesBySym, dates, profile, 2.0, 1000);
    return {
      profileId: id,
      label: profile.label,
      targetAnnVolPct: Math.round(profile.targetAnnVol * 100),
      realizedAnnVol1xPct: r1.realizedAnnVolPct,
      turnoverAnnualized1x: r1.turnoverAnnualized,
      normal1x: r1.metrics,
      stressed2x: r2.metrics,
      recommendedForLive: r1.metrics.passesInstitutionalGate && r2.metrics.passesInstitutionalGate && r2.metrics.totalReturnPct > 0,
    };
  });
}
