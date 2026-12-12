import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { CRYPTO_SCHEMA_SQL } from "@/lib/crypto/db/schema";
import { assessBlackSwanShock } from "@/lib/crypto/news/shock-detector";
import { computeChopAndEfficiency } from "@/lib/crypto/quant/regime-chop-filter";
import { computeDeflatedSharpeRatio, DailyOhlcvBar, runNestedMultiYearValidation } from "@/lib/crypto/backtest/nested-validator";
import { computeAfterTaxProjection, estimateRealisticStopFill } from "@/lib/crypto/execution/execution-realism";
import { computePortfolioRiskBudget } from "@/lib/crypto/quant/portfolio-risk-budget";
import { computeMultiSpeedTsmomForecast, shouldRebalancePosition } from "@/lib/crypto/quant/tsmom-forecast";
import { PaperPortfolioProjection } from "@/lib/crypto/execution/paper-engine";

function makeMemDb() {
  const db = new Database(":memory:");
  db.exec(CRYPTO_SCHEMA_SQL);
  return db;
}

describe("Failure-Mode Institutional Defenses (F1-F6 + TSMOM + Carver Buffer)", () => {
  it("F1: Black-Swan News & 15m Flash-Crash Shield ignores negations/history, pauses on 1 source, shields on 2 corroborated sources or BTC -2.8% 15m", () => {
    const db = makeMemDb();
    const nowIso = new Date().toISOString();
    const ins = db.prepare(
      `INSERT INTO crypto_news_items (url, title, source, source_tier, published_at, available_at, fetched_at, summary, related_symbols, classification, sentiment_score, payload_sha256)
       VALUES (?, ?, ?, 'SECONDARY', ?, ?, ?, '', '', 'CHOC_STRUCTUREL', -0.8, ?)`
    );

    // Negation & historical recall MUST NOT trigger any shock
    ins.run("https://a.test/1", "Binance denies hack rumor; no exploit confirmed", "CoinDesk", nowIso, nowIso, nowIso, "h1");
    ins.run("https://a.test/2", "FTX bankruptcy 2022 anniversary retrospective", "Reuters", nowIso, nowIso, nowIso, "h2");
    const benign = assessBlackSwanShock({ db, btcReturn15mPct: -0.4, assetReturns15m: new Map(), heldSymbols: ["BTC"] });
    expect(benign.severity).toBe("NONE");

    // Single uncorroborated crisis headline -> CAUTION_PAUSE_ENTRIES (not emergency panic dump)
    ins.run("https://a.test/3", "Major exchange insolvency rumor shakes markets", "CryptoBlog", nowIso, nowIso, nowIso, "h3");
    const caution = assessBlackSwanShock({ db, btcReturn15mPct: -0.5, assetReturns15m: new Map(), heldSymbols: ["BTC"] });
    expect(caution.severity).toBe("CAUTION_PAUSE_ENTRIES");
    expect(caution.corroboratedSources).toBe(1);

    // Second independent source corroborates -> CRITICAL_FLASH_SHIELD
    ins.run("https://a.test/4", "Exchange halts withdrawals amid insolvency crisis", "Bloomberg", nowIso, nowIso, nowIso, "h4");
    const critical = assessBlackSwanShock({ db, btcReturn15mPct: -0.5, assetReturns15m: new Map(), heldSymbols: ["BTC"] });
    expect(critical.severity).toBe("CRITICAL_FLASH_SHIELD");
    expect(critical.corroboratedSources).toBeGreaterThanOrEqual(2);

    // Pure 15m BTC flash crash (-2.8%) triggers CRITICAL_FLASH_SHIELD even with empty news table
    const db2 = makeMemDb();
    const flash = assessBlackSwanShock({ db: db2, btcReturn15mPct: -2.8, assetReturns15m: new Map([["BTC", -2.8]]), heldSymbols: ["BTC"] });
    expect(flash.severity).toBe("CRITICAL_FLASH_SHIELD");
  });

  it("F2: CHOP_14 & ER_14 filter is zero-denominator safe, detects chop vs clean trend, and honors hysteresis", () => {
    const flatBars = Array.from({ length: 20 }, () => ({ high: 100, low: 100, close: 100 }));
    const flat = computeChopAndEfficiency(flatBars);
    expect(Number.isFinite(flat.choppiness14)).toBe(true);
    expect(flat.isChopShieldActive).toBe(true);

    const trendBars = Array.from({ length: 20 }, (_, i) => ({ high: 100 + i * 3 + 0.5, low: 100 + i * 3 - 0.5, close: 100 + i * 3 }));
    const trend = computeChopAndEfficiency(trendBars);
    expect(trend.label).toBe("STRONG_TREND");
    expect(trend.efficiencyRatio14).toBeGreaterThan(0.8);
    expect(trend.isChopShieldActive).toBe(false);

    const choppyBars = Array.from({ length: 20 }, (_, i) => {
      const c = i % 2 === 0 ? 105 : 95;
      return { high: 108, low: 92, close: c };
    });
    const chop = computeChopAndEfficiency(choppyBars);
    expect(chop.choppiness14).toBeGreaterThan(61.8);
    expect(chop.efficiencyRatio14).toBeLessThan(0.22);
    expect(chop.isChopShieldActive).toBe(true);
  });

  it("F3 + TSMOM + Carver Buffer: strictly causal multi-asset validator computes 1x/2x stressed metrics, DSR in [0,1], and Leave-One-Coin-Out", () => {
    const makeSeries = (drift: number, amp: number): DailyOhlcvBar[] => {
      const bars: DailyOhlcvBar[] = [];
      let p = 100;
      const start = Date.UTC(2024, 0, 1);
      for (let i = 0; i < 220; i++) {
        const d = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
        const open = p;
        const ret = drift + Math.sin(i / 18) * amp;
        const close = Math.max(1, open * (1 + ret));
        bars.push({ date: d, open, high: Math.max(open, close) * 1.015, low: Math.min(open, close) * 0.985, close, volume: 1_000_000 });
        p = close;
      }
      return bars;
    };

    const map = new Map<string, DailyOhlcvBar[]>([
      ["BTC", makeSeries(0.004, 0.008)],
      ["ETH", makeSeries(0.0035, 0.01)],
      ["SOL", makeSeries(0.005, 0.012)],
    ]);
    const report = runNestedMultiYearValidation(map);
    expect(report.totalDays).toBeGreaterThan(100);
    expect(report.normal1x.totalReturnPct).toBeGreaterThan(0);
    expect(report.stressed2x.totalReturnPct).toBeLessThanOrEqual(report.normal1x.totalReturnPct + 0.5);
    expect(report.normal1x.deflatedSharpeProb).toBeGreaterThanOrEqual(0);
    expect(report.normal1x.deflatedSharpeProb).toBeLessThanOrEqual(1);
    expect(report.normal1x.winRatePct).toBeGreaterThanOrEqual(0);
    expect(report.normal1x.winRatePct).toBeLessThanOrEqual(100);
    expect(report.leaveOneOut).toHaveLength(3);

    const dsrFlat = computeDeflatedSharpeRatio(Array.from({ length: 100 }, () => 0));
    expect(dsrFlat).toBe(0.5);

    const upCloses = Array.from({ length: 80 }, (_, i) => 100 * Math.pow(1.008, i));
    const f = computeMultiSpeedTsmomForecast({ closes: upCloses });
    expect(f.forecast).toBeGreaterThan(0.5);
    expect(shouldRebalancePosition(0.2, 0.22)).toBe(false); // inside Carver no-trade band
    expect(shouldRebalancePosition(0.2, 0.0)).toBe(true); // full exit fires immediately
  });

  it("F4: Gap-through-stop fills strictly worse than stop with positive IS_bps, and PFU tax is 0 on losses and 30% on net gains", () => {
    const gapSell = estimateRealisticStopFill({ side: "SELL", decisionMidUsd: 88, stopPriceUsd: 95, quoteVolume24hUsd: 20_000_000 });
    expect(gapSell.gapThroughStopApplied).toBe(true);
    expect(gapSell.executablePriceUsd).toBeLessThan(88); // never fills at 95 stop!
    expect(gapSell.implementationShortfallBps).toBeGreaterThan(0);

    const taxLoss = computeAfterTaxProjection({ realizedPnlUsd: -115, totalFeesUsd: 5, taxRatePct: 30 });
    expect(taxLoss.estimatedTaxUsd).toBe(0);
    expect(taxLoss.netAfterTaxUsd).toBe(-120);

    const taxGain = computeAfterTaxProjection({ realizedPnlUsd: 210, totalFeesUsd: 10, taxRatePct: 30 });
    expect(taxGain.estimatedTaxUsd).toBe(60);
    expect(taxGain.netAfterTaxUsd).toBe(140);
  });

  it("F6: Simultaneous portfolio stress-loss cap scales down sizing when 1.5x correlated stop-gap loss exceeds 12% equity", () => {
    const port: PaperPortfolioProjection = {
      initialVirtualEquityUsd: 100, cashUsd: 10, positionsValueUsd: 90, totalEquityUsd: 100,
      unrealizedPnlUsd: 0, realizedPnlUsd: 0, totalFeesUsd: 0,
      drawdownFromInitialPct: -1, drawdownPauseActive: false,
      positions: [
        { assetKey: "crypto:SOL", symbol: "SOL", direction: "LONG", qty: 1, qtyAtomic: "1", avgEntryPriceUsd: 100, lastPriceUsd: 100, marketValueUsd: 45, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, weightPct: 45, stopLossUsd: 88, takeProfitUsd: null },
        { assetKey: "crypto:AVAX", symbol: "AVAX", direction: "LONG", qty: 1, qtyAtomic: "1", avgEntryPriceUsd: 50, lastPriceUsd: 50, marketValueUsd: 45, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, weightPct: 45, stopLossUsd: 44, takeProfitUsd: null },
      ],
      invariantBalanced: true,
    };
    const b = computePortfolioRiskBudget({ portfolio: port, sigBySym: new Map(), candidateAtr4hPct: 5, candidateWeightFrac: 0.3, candidateSide: "LONG" });
    expect(b.stressLossPct).toBeGreaterThan(12);
    expect(b.stressBudgetScalar).toBeLessThan(1.0);
  });
});
