import {
  computeMultiSpeedTsmomForecast,
  computeSmoothDrawdownThrottle,
  DEFAULT_TSMOM_HORIZONS,
  shouldRebalancePosition,
} from "../quant/tsmom-forecast";
import {
  buildScenarioMetrics,
  computeDeflatedSharpeRatio,
  computeEqualWeightBenchmark,
  DailyOhlcvBar,
  MultiYearScenarioMetrics,
} from "./dsr-stats";

export { computeDeflatedSharpeRatio };
export type { DailyOhlcvBar, MultiYearScenarioMetrics };

export interface LeaveOneOutResult {
  droppedAsset: string;
  stressed2xReturnPct: number;
  stressed2xSharpe: number;
}

export interface NestedValidationReport {
  assetsTested: string[];
  startDate: string;
  endDate: string;
  totalDays: number;
  horizons: number[];
  benchmarkEqualWeightReturnPct: number;
  benchmarkMaxDrawdownPct: number;
  normal1x: MultiYearScenarioMetrics;
  stressed2x: MultiYearScenarioMetrics;
  leaveOneOutPositiveRatio: string;
  leaveOneOut: LeaveOneOutResult[];
  verdict: "VALIDATED_EDGE_2X" | "MARGINAL_EDGE_1X_ONLY" | "NO_ROBUST_EDGE";
}

/**
 * F3 — Strictly Causal Multi-Asset Walk-Forward Replay Validator (<= 200 lines):
 * Uses shared AQR/Man AHL/Carver Multi-Speed Vol-Scaled TSMOM + Carver Position Buffering.
 * Signal strictly evaluated at bar t close -> executed at bar t+1 open (ZERO look-ahead!).
 * Tests 1x (25 bps/side) & 2x (50 bps/side = 100 bps RT) + short carry + Leave-One-Coin-Out.
 */
function simulateTsmomScenario(
  seriesBySym: Map<string, DailyOhlcvBar[]>,
  dates: string[],
  costMultiplier: number,
  horizons: readonly number[] = DEFAULT_TSMOM_HORIZONS
): MultiYearScenarioMetrics {
  const perSideCost = 0.0025 * costMultiplier;
  const shortDailyCarry = 0.00015 * costMultiplier;
  const syms = Array.from(seriesBySym.keys());
  const warmup = Math.max(...horizons) + 5;

  const byDate = new Map<string, Map<string, DailyOhlcvBar>>();
  const idxByDate = new Map<string, Map<string, number>>();
  const closesBySym = new Map<string, number[]>();
  for (const [sym, bars] of seriesBySym) {
    const bm = new Map<string, DailyOhlcvBar>();
    const im = new Map<string, number>();
    bars.forEach((b, k) => { bm.set(b.date, b); im.set(b.date, k); });
    byDate.set(sym, bm);
    idxByDate.set(sym, im);
    closesBySym.set(sym, bars.map((b) => b.close));
  }

  let eq = 1000; let peak = 1000; let maxDd = 0;
  let trades = 0; let wins = 0; let grossWin = 0; let grossLoss = 0;
  const weights = new Map<string, number>();
  const dailyRets: number[] = [];

  for (let i = warmup; i < dates.length - 1; i++) {
    const d = dates[i]; const dNext = dates[i + 1];
    const ddPct = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    const ddThrottle = computeSmoothDrawdownThrottle(ddPct);

    const rawTargets = new Map<string, number>();
    let grossSum = 0;
    for (const s of syms) {
      const idx = idxByDate.get(s)?.get(d);
      if (idx === undefined || idx < warmup) continue;
      const res = computeMultiSpeedTsmomForecast({
        closes: closesBySym.get(s)!,
        endIdx: idx,
        horizons,
        shortCap: 0.25,
        targetDailyVol: 0.025,
        universeSize: syms.length,
        ddThrottle,
      });
      rawTargets.set(s, res.targetWeight);
      grossSum += Math.abs(res.targetWeight);
    }

    const grossScale = grossSum > 1.0 ? 1.0 / grossSum : 1.0;
    let costFrac = 0; let dayRet = 0;
    for (const s of syms) {
      const curBar = byDate.get(s)?.get(d);
      const nextBar = byDate.get(s)?.get(dNext);
      if (!curBar || !nextBar || curBar.close <= 0 || nextBar.open <= 0) continue;

      const prevW = weights.get(s) ?? 0;
      const ovnRet = (nextBar.open - curBar.close) / curBar.close;
      const targetW = (rawTargets.get(s) ?? 0) * grossScale;

      let newW = prevW;
      if (shouldRebalancePosition(prevW, targetW)) {
        costFrac += Math.abs(targetW - prevW) * perSideCost;
        trades++;
        newW = targetW;
        weights.set(s, newW);
      }

      const intraRet = (nextBar.close - nextBar.open) / nextBar.open;
      const carry = newW < 0 ? Math.abs(newW) * shortDailyCarry : 0;
      dayRet += prevW * ovnRet + newW * intraRet - carry;
    }

    const netDayRet = dayRet - costFrac;
    const pnlUsd = eq * netDayRet;
    if (pnlUsd > 0) { wins++; grossWin += pnlUsd; } else if (pnlUsd < 0) { grossLoss += Math.abs(pnlUsd); }
    eq *= 1 + netDayRet;
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
    dailyRets.push(netDayRet);
  }

  return buildScenarioMetrics({ costMultiplier, perSideCost, finalEq: eq, maxDd, dailyRets, trades, wins, grossWin, grossLoss });
}

export function runNestedMultiYearValidation(
  seriesBySym: Map<string, DailyOhlcvBar[]>,
  options: { horizons?: readonly number[]; runLeaveOneOut?: boolean } = {}
): NestedValidationReport {
  const horizons = options.horizons ?? DEFAULT_TSMOM_HORIZONS;
  const syms = Array.from(seriesBySym.keys());
  const dateSet = new Set<string>();
  for (const bars of seriesBySym.values()) for (const b of bars) dateSet.add(b.date);
  const dates = Array.from(dateSet).sort();
  const warmup = Math.max(...horizons) + 5;

  const bm = computeEqualWeightBenchmark(seriesBySym, dates, Math.min(warmup, Math.max(0, dates.length - 1)));
  const normal1x = simulateTsmomScenario(seriesBySym, dates, 1.0, horizons);
  const stressed2x = simulateTsmomScenario(seriesBySym, dates, 2.0, horizons);

  const leaveOneOut: LeaveOneOutResult[] = [];
  if (options.runLeaveOneOut !== false && syms.length >= 3) {
    for (const drop of syms) {
      const sub = new Map<string, DailyOhlcvBar[]>();
      for (const s of syms) if (s !== drop) sub.set(s, seriesBySym.get(s)!);
      const sub2x = simulateTsmomScenario(sub, dates, 2.0, horizons);
      leaveOneOut.push({ droppedAsset: drop, stressed2xReturnPct: sub2x.totalReturnPct, stressed2xSharpe: sub2x.sharpeAnn });
    }
  }
  const posLoo = leaveOneOut.filter((x) => x.stressed2xReturnPct > 0).length;
  const verdict: NestedValidationReport["verdict"] =
    stressed2x.totalReturnPct > 0 && stressed2x.totalReturnPct > bm.returnPct && (leaveOneOut.length === 0 || posLoo === leaveOneOut.length)
      ? stressed2x.passesInstitutionalGate ? "VALIDATED_EDGE_2X" : "MARGINAL_EDGE_1X_ONLY"
      : normal1x.passesInstitutionalGate
      ? "MARGINAL_EDGE_1X_ONLY"
      : "NO_ROBUST_EDGE";

  return {
    assetsTested: syms,
    startDate: dates[warmup] ?? "",
    endDate: dates[dates.length - 1] ?? "",
    totalDays: Math.max(0, dates.length - warmup),
    horizons: [...horizons],
    benchmarkEqualWeightReturnPct: bm.returnPct,
    benchmarkMaxDrawdownPct: bm.maxDrawdownPct,
    normal1x,
    stressed2x,
    leaveOneOutPositiveRatio: `${posLoo}/${leaveOneOut.length}`,
    leaveOneOut,
    verdict,
  };
}
