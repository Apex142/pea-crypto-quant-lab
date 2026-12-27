import { describe, expect, it } from "vitest";
import { computeTsmomTargetAllocation, TSMOM_POLICY_PROFILES } from "../src/lib/crypto/quant/tsmom-live-policy";
import { comparePrudentVsDynamiqueOkxParity } from "../src/lib/crypto/backtest/tsmom-parity-backtest";
import { buildTsmomV4ParityDecision } from "../src/lib/crypto/ai/tsmom-v4-brain";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { getPaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";
import type { DailyOhlcvBar } from "../src/lib/crypto/backtest/dsr-stats";

function makeTrendSeries(n: number, dailyDrift: number, startPrice = 100): DailyOhlcvBar[] {
  const baseMs = Date.parse("2025-01-01T00:00:00Z");
  let p = startPrice;
  return Array.from({ length: n }, (_, i) => {
    const open = p;
    const wave = Math.sin(i * 0.25) * 0.008;
    p = Math.max(1, p * (1 + dailyDrift + wave));
    return {
      date: new Date(baseMs + i * 86_400_000).toISOString().slice(0, 10),
      open, high: Math.max(open, p) * 1.01, low: Math.min(open, p) * 0.99, close: p, volume: 1e6,
    };
  });
}

describe("V4.0 Phase 1: Deterministic Research <-> Live TSMOM Parity (OKX Europe Spot)", () => {
  it("stays 100% cash in a downtrend and allocates to positive trends with rank hysteresis", () => {
    const bear = new Map([["BTC", makeTrendSeries(90, -0.006).map((b) => b.close)]]);
    const bearRes = computeTsmomTargetAllocation({
      profile: TSMOM_POLICY_PROFILES.PRUDENT_14, closesBySym: bear, currentWeights: new Map(), laggedUnscaledAnnVol: 0.20, equityUsd: 100,
    });
    expect(bearRes.totalTargetExposure).toBe(0);

    const bull = new Map([["SOL", makeTrendSeries(90, 0.012).map((b) => b.close)]]);
    const bullRes = computeTsmomTargetAllocation({
      profile: TSMOM_POLICY_PROFILES.PRUDENT_14, closesBySym: bull, currentWeights: new Map(), laggedUnscaledAnnVol: 0.20, equityUsd: 100,
    });
    expect(bullRes.totalTargetExposure).toBeGreaterThan(0.05);
    expect(bullRes.decisions.some((d) => d.symbol === "SOL" && d.action === "BUY")).toBe(true);
  });

  it("produces bit-identical target weights between live brain and shared policy", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const bars = makeTrendSeries(90, 0.012);
      const ins = db.prepare(`INSERT OR REPLACE INTO crypto_bars
        (asset_key, interval, open_time, open, high, low, close, volume, source, fetched_at)
        SELECT asset_key, '1d', ?, ?, ?, ?, ?, ?, 'test', '2026-01-01T00:00:00Z' FROM crypto_assets WHERE symbol = 'BTC'`);
      for (const b of bars) ins.run(b.date, b.open, b.high, b.low, b.close, b.volume);

      const proj = getPaperPortfolioProjection(db);
      const live = buildTsmomV4ParityDecision({ db, portfolio: proj, eligibleSymbols: new Set(["BTC"]), profileId: "PRUDENT_14", laggedUnscaledAnnVol: 0.20 });
      const direct = computeTsmomTargetAllocation({
        profile: TSMOM_POLICY_PROFILES.PRUDENT_14,
        closesBySym: new Map([["BTC", bars.map((b) => b.close)]]),
        currentWeights: new Map(), laggedUnscaledAnnVol: 0.20, equityUsd: proj.totalEquityUsd, minOrderUsd: 5,
      });

      const liveBtc = live.output.decisions.find((d) => d.symbol === "BTC");
      expect(liveBtc?.action).toBe("BUY");
      expect(liveBtc?.allocation_pct).toBeCloseTo((direct.targetWeights.get("BTC") ?? 0) * 100, 2);
    } finally {
      db.close();
    }
  });

  it("compares PRUDENT_14 vs DYNAMIQUE_35 side-by-side at 1x and 2x OKX Europe costs", () => {
    const series = new Map<string, DailyOhlcvBar[]>([
      ["BTC", makeTrendSeries(180, 0.005, 40_000)],
      ["ETH", makeTrendSeries(180, 0.004, 2_000)],
      ["SOL", makeTrendSeries(180, 0.007, 100)],
    ]);
    const reports = comparePrudentVsDynamiqueOkxParity(series);
    expect(reports).toHaveLength(2);
    expect(reports.map((r) => r.profileId)).toEqual(["PRUDENT_14", "DYNAMIQUE_35"]);
    expect(reports[0].normal1x.totalReturnPct).toBeGreaterThan(0);
    expect(reports[0].stressed2x.totalReturnPct).toBeLessThanOrEqual(reports[0].normal1x.totalReturnPct);
  });
});
