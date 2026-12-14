import { describe, expect, it } from "vitest";
import { computeEqualWeightBenchmark, buildScenarioMetrics, DailyOhlcvBar, MultiYearScenarioMetrics } from "../src/lib/crypto/backtest/dsr-stats";
import { assessHistoricalValidation, RobustnessScenario } from "../src/lib/crypto/backtest/validation-gates";
import { runNestedMultiYearValidation } from "../src/lib/crypto/backtest/nested-validator";

const metric: MultiYearScenarioMetrics = { costMultiplier: 2, perSideCostPct: 0.5, totalReturnPct: 40,
  cagrPct: 15, maxDrawdownPct: -10, sharpeAnn: 1.2, sortinoAnn: 1.5, deflatedSharpeProb: 0.95,
  bootstrapDailyLcb95Pct: 0.01, tradesExecuted: 50, winRatePct: 60, profitFactor: 1.6, passesInstitutionalGate: true };
const loo: RobustnessScenario[] = Array.from({ length: 3 }, () => ({ stressed2xReturnPct: 20,
  stressed2xSharpe: 1, stressed2xLcb95Pct: 0.005, stressed2xDsr: 0.9, passesRobustnessGate: true }));
const assess = (overrides: Partial<Parameters<typeof assessHistoricalValidation>[0]> = {}) =>
  assessHistoricalValidation({ normal: metric, stressed: metric, leaveOneOut: loo, evaluatedDays: 730, assets: 3, ...overrides });
const bar = (date: string, close: number, open = close): DailyOhlcvBar => ({ date, open, close, high: Math.max(open, close), low: Math.min(open, close), volume: 100 });

describe("Honest historical validation gates and investable benchmark", () => {
  it("requires confidence, sample size and actual robust exclusions for a validated verdict", () => {
    expect(assess().verdict).toBe("VALIDATED_EDGE_2X");
    expect(assess({ leaveOneOut: [] }).verdict).not.toBe("VALIDATED_EDGE_2X");
    expect(assess({ evaluatedDays: 364 }).verdict).toBe("NO_ROBUST_EDGE");
    expect(assess({ assets: 2 }).verdict).toBe("NO_ROBUST_EDGE");
    expect(assess({ stressed: { ...metric, bootstrapDailyLcb95Pct: -0.001 } }).verdict).not.toBe("VALIDATED_EDGE_2X");
    expect(assess({ stressed: { ...metric, passesInstitutionalGate: false } }).verdict).not.toBe("VALIDATED_EDGE_2X");
    expect(assess({ leaveOneOut: [...loo.slice(0, 2), { ...loo[0], stressed2xDsr: 0.5 }] }).verdict).not.toBe("VALIDATED_EDGE_2X");
    expect(assess({ leaveOneOut: [...loo.slice(0, 2), { ...loo[0], stressed2xLcb95Pct: -0.01 }] }).verdict).not.toBe("VALIDATED_EDGE_2X");
  });

  it("does not promote a short lucky run even when its returns are positive", () => {
    const dailyRets = Array.from({ length: 100 }, (_, i) => 0.004 + Math.sin(i) * 0.002);
    const result = buildScenarioMetrics({ costMultiplier: 1, perSideCost: 0.0025, finalEq: 1500,
      maxDd: 3, dailyRets, trades: 30, wins: 100, grossWin: 500, grossLoss: 10 });
    expect(result.totalReturnPct).toBeGreaterThan(0);
    expect(result.bootstrapDailyLcb95Pct).toBeGreaterThan(0);
    expect(result.passesInstitutionalGate).toBe(false);
  });

  it("retains cash sleeves for future listings and never dilutes an existing winning sleeve", () => {
    const dates = ["2026-01-01", "2026-01-02", "2026-01-03"];
    const data = new Map([
      ["EARLY", [bar(dates[0], 100), bar(dates[1], 200), bar(dates[2], 200)]],
      ["LATE", [bar(dates[2], 100)]],
    ]);
    const result = computeEqualWeightBenchmark(data, dates, 0);
    expect(result.returnPct).toBe(50);
    expect(result.maxDrawdownPct).toBe(0);
    // Both assets retain their initial half of the capital; no future close is backfilled.
    data.set("LATE", [bar(dates[2], 200, 100)]);
    expect(computeEqualWeightBenchmark(data, dates, 0).returnPct).toBe(100);
  });

  it("does not reweight holdings when a quoted asset has a missing candle", () => {
    const dates = ["2026-01-01", "2026-01-02", "2026-01-03"];
    const data = new Map([
      ["A", [bar(dates[0], 100), bar(dates[1], 200), bar(dates[2], 200)]],
      ["B", [bar(dates[0], 100), bar(dates[2], 100)]],
    ]);
    const result = computeEqualWeightBenchmark(data, dates, 0);
    expect(result.returnPct).toBe(50);
    expect(result.maxDrawdownPct).toBe(0);
  });

  it("discloses that the daily policy and skipped LOO do not validate the live autonomous bot", () => {
    const dates = Array.from({ length: 160 }, (_, i) => new Date(Date.UTC(2025, 0, 1) + i * 86400000).toISOString().slice(0, 10));
    const data = new Map(["BTC", "ETH", "SOL"].map((symbol) => [symbol, dates.map((d, i) => bar(d, 100 * 1.002 ** i))]));
    const report = runNestedMultiYearValidation(data, { runLeaveOneOut: false });
    expect(report.validationScope).toBe("DAILY_TSMOM_ONLY");
    expect(report.scopeDisclosure).toContain("ni le ML autonome");
    expect(report.leaveOneOut).toHaveLength(0);
    expect(report.verdict).toBe("NO_ROBUST_EDGE");
    expect(report.totalDays).toBe(94);
    expect(report.validationChecks.find((c) => c.label.includes("exclusions"))?.passed).toBe(false);
  });
});
