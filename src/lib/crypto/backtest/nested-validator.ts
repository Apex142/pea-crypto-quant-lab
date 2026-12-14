import { computeMultiSpeedTsmomForecast, DEFAULT_TSMOM_HORIZONS } from "../quant/tsmom-forecast";
import { assessHistoricalValidation, RobustnessScenario } from "./validation-gates";
import {
  buildScenarioMetrics,
  computeDeflatedSharpeRatio,
  computeEqualWeightBenchmark,
  DailyOhlcvBar,
  MultiYearScenarioMetrics,
} from "./dsr-stats";

export { computeDeflatedSharpeRatio };
export type { DailyOhlcvBar, MultiYearScenarioMetrics };

export interface LeaveOneOutResult extends RobustnessScenario {
  droppedAsset: string;
}

export interface NestedValidationReport {
  validationScope: "DAILY_TSMOM_ONLY";
  scopeDisclosure: string;
  benchmarkDisclosure: string;
  validationChecks: Array<{ label: string; passed: boolean }>;
  assetsTested: string[];
  totalAssetDays: number;
  startDate: string;
  endDate: string;
  totalDays: number;
  horizons: number[];
  targetAnnVolPct: number;
  survivorshipDisclosure: string;
  benchmarkEqualWeightReturnPct: number;
  benchmarkMaxDrawdownPct: number;
  normal1x: MultiYearScenarioMetrics;
  stressed2x: MultiYearScenarioMetrics;
  leaveOneOutPositiveRatio: string;
  leaveOneOut: LeaveOneOutResult[];
  verdict: "VALIDATED_EDGE_2X" | "MARGINAL_EDGE_1X_ONLY" | "NO_ROBUST_EDGE";
}

const SECTOR_MAP: Record<string, string> = {
  BTC: "L1", ETH: "L1", SOL: "L1", BNB: "L1", AVAX: "L1", ADA: "L1", DOT: "L1", ATOM: "L1",
  NEAR: "L1", SUI: "L1", APT: "L1", ICP: "L1", HBAR: "L1", VET: "L1", ALGO: "L1",
  LINK: "DEFI", UNI: "DEFI", AAVE: "DEFI", INJ: "DEFI", ARB: "L2", OP: "L2",
  FIL: "INFRA", GRT: "INFRA", RENDER: "AI", FET: "AI", TAO: "AI",
  XRP: "PAY", LTC: "PAY", BCH: "PAY", DOGE: "MEME",
};

/** Fixed daily TSMOM [10,30,60] + lagged EWMA volatility targeting and relative position buffer.
 * Closed bar t signals execute at t+1 open. This is separate from the autonomous intraday policy.
 */
function simulateCodexVolTargetedScenario(
  seriesBySym: Map<string, DailyOhlcvBar[]>,
  dates: string[],
  costMultiplier: number,
  horizons: readonly number[] = DEFAULT_TSMOM_HORIZONS,
  targetAnnVol = 0.14
): MultiYearScenarioMetrics {
  const perSideCost = 0.0025 * costMultiplier;
  const shortDailyCarry = 0.00015 * costMultiplier;
  const syms = Array.from(seriesBySym.keys());
  const warmup = Math.max(...horizons) + 5;
  const activeN = Math.max(6, syms.length);
  const minBand = Math.max(0.03, 0.24 / Math.sqrt(activeN));
  const minConvictionF = 0.5;

  const byDate = new Map<string, Map<string, DailyOhlcvBar>>();
  const idxByDate = new Map<string, Map<string, number>>();
  const closesBySym = new Map<string, number[]>();
  for (const [sym, bars] of seriesBySym) {
    const bm = new Map<string, DailyOhlcvBar>();
    const im = new Map<string, number>();
    bars.forEach((b, k) => { bm.set(b.date, b); im.set(b.date, k); });
    byDate.set(sym, bm); idxByDate.set(sym, im); closesBySym.set(sym, bars.map((b) => b.close));
  }

  let eq = 1000; let peak = 1000; let maxDd = 0;
  let trades = 0; let wins = 0; let grossWin = 0; let grossLoss = 0;
  const weights = new Map<string, number>();
  const unscaledWeights = new Map<string, number>();
  let ewmaUnscaledVar = (0.20 / Math.sqrt(365)) ** 2;
  const lambda = Math.exp(-Math.log(2) / 30);
  const dailyRets: number[] = [];

  for (let i = warmup; i < dates.length - 1; i++) {
    const d = dates[i]; const dNext = dates[i + 1];
    const unscaledTargets = new Map<string, number>();
    let grossU = 0;

    const eligibleSyms = syms.filter((s) => { const idx = idxByDate.get(s)?.get(d); return idx !== undefined && idx >= warmup; });
    const eligibleN = Math.max(1, eligibleSyms.length);
    for (const s of eligibleSyms) {
      const idx = idxByDate.get(s)!.get(d)!;
      const res = computeMultiSpeedTsmomForecast({
        closes: closesBySym.get(s)!, endIdx: idx, horizons, shortCap: 0.25, targetDailyVol: 0.025, universeSize: eligibleN, ddThrottle: 1.0,
      });
      const f = res.forecast >= minConvictionF ? res.forecast : res.forecast <= -minConvictionF * 0.25 ? res.forecast : 0;
      if (f === 0) continue;
      const w = Math.max(-0.08, Math.min(0.18, (f * (0.045 / res.dailySigma)) / Math.sqrt(eligibleN)));
      unscaledTargets.set(s, w);
      grossU += Math.abs(w);
    }

    const uScale = grossU > 1.0 ? 1.0 / grossU : 1.0;
    const sigmaAnnLag = Math.sqrt(Math.max(1e-10, ewmaUnscaledVar) * 365);
    const volScalar = Math.min(1.0, targetAnnVol / Math.max(0.05, sigmaAnnLag));

    let costFrac = 0; let ovnPortRet = 0; let intraPortRet = 0; let carryTotal = 0; let uOvnPortRet = 0; let uIntraPortRet = 0;
    for (const s of syms) {
      const curBar = byDate.get(s)?.get(d);
      const nextBar = byDate.get(s)?.get(dNext);
      if (!curBar || !nextBar || curBar.close <= 0 || nextBar.open <= 0) continue;

      const prevW = weights.get(s) ?? 0;
      const prevU = unscaledWeights.get(s) ?? 0;
      const ovnRet = (nextBar.open - curBar.close) / curBar.close;
      const uTarget = (unscaledTargets.get(s) ?? 0) * uScale;
      const targetW = uTarget * volScalar;

      const band = Math.max(minBand, 0.40 * Math.max(Math.abs(targetW), Math.abs(prevW)));
      let newW = prevW;
      if (Math.abs(targetW - prevW) > band || (targetW === 0 && Math.abs(prevW) > 0.015) || targetW * prevW < 0) {
        costFrac += Math.abs(targetW - prevW) * perSideCost;
        trades++;
        newW = targetW;
        weights.set(s, newW);
      }
      unscaledWeights.set(s, uTarget);

      const intraRet = (nextBar.close - nextBar.open) / nextBar.open;
      ovnPortRet += prevW * ovnRet; intraPortRet += newW * intraRet;
      carryTotal += newW < 0 ? Math.abs(newW) * shortDailyCarry : 0;
      uOvnPortRet += prevU * ovnRet; uIntraPortRet += uTarget * intraRet;
    }

    const unscaledDayRet = (1 + uOvnPortRet) * (1 + uIntraPortRet) - 1;
    ewmaUnscaledVar = lambda * ewmaUnscaledVar + (1 - lambda) * (unscaledDayRet * unscaledDayRet);
    const netDayRet = (1 + ovnPortRet - costFrac) * (1 + intraPortRet) - 1 - carryTotal;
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
  options: { horizons?: readonly number[]; runLeaveOneOut?: boolean; targetAnnVol?: number } = {}
): NestedValidationReport {
  const horizons = options.horizons ?? DEFAULT_TSMOM_HORIZONS;
  const targetAnnVol = options.targetAnnVol ?? 0.14;
  const syms = Array.from(seriesBySym.keys());
  const dateSet = new Set<string>();
  let totalAssetDays = 0;
  for (const bars of seriesBySym.values()) {
    totalAssetDays += bars.length;
    for (const b of bars) dateSet.add(b.date);
  }
  const dates = Array.from(dateSet).sort();
  const warmup = Math.max(...horizons) + 5;

  const bm = computeEqualWeightBenchmark(seriesBySym, dates, Math.min(warmup, Math.max(0, dates.length - 1)));
  const normal1x = simulateCodexVolTargetedScenario(seriesBySym, dates, 1.0, horizons, targetAnnVol);
  const stressed2x = simulateCodexVolTargetedScenario(seriesBySym, dates, 2.0, horizons, targetAnnVol);

  const leaveOneOut: LeaveOneOutResult[] = [];
  if (options.runLeaveOneOut !== false && syms.length >= 3) {
    const groups = syms.length >= 10
      ? [{ label: "SOL", drop: new Set(["SOL"]) }, ...["L1", "DEFI", "AI", "MEME", "PAY"].map((sec) => ({ label: `Secteur ${sec}`, drop: new Set(syms.filter((s) => SECTOR_MAP[s] === sec)) }))]
      : syms.map((s) => ({ label: s, drop: new Set([s]) }));
    for (const g of groups) {
      const sub = new Map<string, DailyOhlcvBar[]>();
      for (const s of syms) if (!g.drop.has(s)) sub.set(s, seriesBySym.get(s)!);
      if (g.drop.size > 0 && sub.size >= 2) {
        const m = simulateCodexVolTargetedScenario(sub, dates, 2.0, horizons, targetAnnVol);
        leaveOneOut.push({ droppedAsset: g.label, stressed2xReturnPct: m.totalReturnPct, stressed2xSharpe: m.sharpeAnn,
          stressed2xLcb95Pct: m.bootstrapDailyLcb95Pct, stressed2xDsr: m.deflatedSharpeProb, passesRobustnessGate: m.passesInstitutionalGate });
      }
    }
  }
  const posLoo = leaveOneOut.filter((x) => x.stressed2xReturnPct > 0).length;
  const evaluatedDays = Math.max(0, dates.length - warmup - 1);
  const { verdict, validationChecks } = assessHistoricalValidation({ normal: normal1x, stressed: stressed2x, leaveOneOut, evaluatedDays, assets: syms.length });

  return {
    validationScope: "DAILY_TSMOM_ONLY", validationChecks,
    scopeDisclosure: "Valide uniquement la stratégie TSMOM quotidienne figée : ni les décisions Gemini/Codex, ni le scanner intraday, ni le ML autonome en production.",
    benchmarkDisclosure: "Poches initiales égales ; cash réservé jusqu'au listing, entrée au premier open disponible après le départ, puis conservation des parts (dernière valorisation connue si une bougie manque). Univers actuel soumis au biais de survivance.",
    assetsTested: syms, totalAssetDays, startDate: dates[warmup] ?? "", endDate: dates[dates.length - 1] ?? "",
    totalDays: evaluatedDays, horizons: [...horizons], targetAnnVolPct: Math.round(targetAnnVol * 100),
    survivorshipDisclosure: "Biais de survivance déclaré : univers composé de 30 majors actuels Binance Spot (aucun backfill pré-listing ; bougies clôturées uniquement).",
    benchmarkEqualWeightReturnPct: bm.returnPct, benchmarkMaxDrawdownPct: bm.maxDrawdownPct,
    normal1x, stressed2x, leaveOneOutPositiveRatio: `${posLoo}/${leaveOneOut.length}`, leaveOneOut, verdict,
  };
}
