import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { CRYPTO_SCHEMA_SQL } from "@/lib/crypto/db/schema";
import { assessBlackSwanShock } from "@/lib/crypto/news/shock-detector";
import { computeChopAndEfficiency } from "@/lib/crypto/quant/regime-chop-filter";
import { computeDeflatedSharpeRatio, DailyOhlcvBar, runNestedMultiYearValidation } from "@/lib/crypto/backtest/nested-validator";
import { computeAfterTaxProjection, estimateRealisticStopFill } from "@/lib/crypto/execution/execution-realism";
import { computePortfolioRiskBudget } from "@/lib/crypto/quant/portfolio-risk-budget";
import { computeMultiSpeedTsmomForecast, shouldRebalancePosition } from "@/lib/crypto/quant/tsmom-forecast";
import { isInstitutionalSpotUsdtSymbol } from "@/lib/crypto/execution/binance-universe";
import { buildPostExecutionNovaSummary } from "@/lib/crypto/ai/nova-narrator";
import { aggregateSocialMoodAndPositioning, scoreSingleSocialPost } from "@/lib/crypto/news/social-sentiment-scorer";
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

  it("Universe 140+ Filter: rejects stablecoins, leveraged tokens, wrapped duplicates, and illiquid microcaps while keeping liquid majors", () => {
    expect(isInstitutionalSpotUsdtSymbol("SOLUSDT", 450_000_000, 120_000)).toBe(true);
    expect(isInstitutionalSpotUsdtSymbol("ENAUSDT", 85_000_000, 45_000)).toBe(true);
    expect(isInstitutionalSpotUsdtSymbol("USDCUSDT", 900_000_000, 300_000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("FDUSDUSDT", 500_000_000, 100_000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("BTCUPUSDT", 50_000_000, 20_000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("WBTCUSDT", 50_000_000, 20_000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("TINYUSDT", 500_000, 10_000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("BOTUSDT", 20_000_000, 800)).toBe(false);
  });

  it("Post-Execution Plain-French Nova Narrator: explains intent, why 0 order ran when blocked, and warns on losing positions", () => {
    const port: PaperPortfolioProjection = {
      initialVirtualEquityUsd: 100, cashUsd: 75, positionsValueUsd: 24, totalEquityUsd: 99,
      unrealizedPnlUsd: -0.45, realizedPnlUsd: -0.55, totalFeesUsd: 0.2,
      drawdownFromInitialPct: -1, drawdownPauseActive: false, invariantBalanced: true,
      positions: [
        { assetKey: "crypto:PEPE", symbol: "PEPE", direction: "LONG", qty: 100, qtyAtomic: "100", avgEntryPriceUsd: 0.25, lastPriceUsd: 0.245, marketValueUsd: 24.5, unrealizedPnlUsd: -0.5, unrealizedPnlPct: -2.0, weightPct: 24.7, stopLossUsd: 0.23, takeProfitUsd: null },
      ],
    };
    const msg = buildPostExecutionNovaSummary({
      universeScannedCount: 132,
      deepScannedCount: 24,
      aiOut: {
        regime_assessment: "ATTACK_MODERATE",
        market_thesis: "test",
        sector_rotation_view: "test",
        self_critique: "test",
        mascot_one_liner: "old hype text",
        decisions: [
          { symbol: "ENA", action: "BUY", allocation_pct: 25, conviction_0_100: 78, hypothesis: "", if_confirmed: "", invalidation: "", quant_reason: "", news_factor: "" },
        ],
      },
      actionsExecuted: ["[Bouclier Chop] BUY ENA bloqué (CHOP=66, ER=0.14) — frais épargnés."],
      ordersExecuted: 0,
      portfolio: port,
    });
    expect(msg).toContain("132 cryptos scannées");
    expect(msg).toContain("acheter ENA");
    expect(msg).toContain("Pourquoi 0 ordre");
    expect(msg).toContain("marché trop indécis");
    expect(msg).toContain("PEPE recule");
  });

  it("Social Mood & Crowd Positioning (Codex Spec): handles negation, discounts spam, detects Euphoria Crowding (E=1) & Contrarian Panic (C=1)", () => {
    const neg = scoreSingleSocialPost("No crash today, not bearish at all");
    expect(neg.polarity).toBeGreaterThan(0);

    const spam = scoreSingleSocialPost("FREE CRYPTO AIRDROP 100x moon join t.me/scam");
    expect(spam.quality).toBe(0.1);

    // Extreme Euphoria Crowding (high hype + crowded retail L/S = 2.6x)
    const euphoria = aggregateSocialMoodAndPositioning(
      [
        { source: "Mastodon", text: "Bitcoin bullish breakout rally moon parabolic 100x fomo!", ageHours: 0.5, engagement: 20, author: "a1" },
        { source: "Reddit", text: "Ethereum surge ath institutional inflows rocket wagmi!", ageHours: 1, engagement: 50, author: "a2" },
      ],
      { btcGlobalLsRatio: 2.6, btcTopTraderLsRatio: 1.4, btcTakerBuySellRatio: 0.92, ethGlobalLsRatio: 2.3, ethTopTraderLsRatio: 1.5 },
      10
    );
    expect(euphoria.crowdingEuphoriaFlag).toBe(true);
    expect(euphoria.moodLabel).toBe("EUPHORIE_CROWD");
    expect(euphoria.cohortDivergenceLog).toBeLessThan(0); // retail more long than top traders

    // Contrarian Panic Candidate (deep negative mood + top traders higher L/S than retail + positive taker flow)
    const panic = aggregateSocialMoodAndPositioning(
      [
        { source: "Mastodon", text: "Crypto crash dump capitulation liquidation panic bleed", ageHours: 0.5, engagement: 15, author: "b1" },
        { source: "HackerNews", text: "Bitcoin selloff fear collapse outflows", ageHours: 1, engagement: 40, author: "b2" },
      ],
      { btcGlobalLsRatio: 1.1, btcTopTraderLsRatio: 1.6, btcTakerBuySellRatio: 1.08, ethGlobalLsRatio: 1.0, ethTopTraderLsRatio: 1.4 },
      4
    );
    expect(panic.contrarianPanicCandidate).toBe(true);
    expect(panic.cohortDivergenceLog).toBeGreaterThan(0.12);

    // Anonymous RSS posts (e.g. Reddit without author metadata) must NOT be capped at 3
    const anonPosts = Array.from({ length: 8 }, (_, idx) => ({
      source: "Reddit",
      text: `Bitcoin institutional adoption rally report number ${idx + 1} today`,
      ageHours: 2,
      engagement: 5,
    }));
    const anonSummary = aggregateSocialMoodAndPositioning(
      anonPosts,
      { btcGlobalLsRatio: 1.2, btcTopTraderLsRatio: 1.3, btcTakerBuySellRatio: 1.0, ethGlobalLsRatio: null, ethTopTraderLsRatio: null },
      5
    );
    expect(anonSummary.uniqueClusters).toBe(8);
    expect(anonSummary.perSourceMood["Reddit"]?.count).toBe(8);
  });

  it("Squeeze-Alpha & Idiosyncratic Alpha: detects SHORT_SQUEEZE_FUEL, LONG_CROWD_TRAP, and excess alpha vs BTC", async () => {
    const { classifySqueezeSignal, computeIdiosyncraticAlpha } = await import("../src/lib/crypto/quant/squeeze-alpha");
    const fuel = classifySqueezeSignal({ priceChg24hPct: 3.5, oiChange4hPct: 4.2, fundingPct: -0.01 });
    expect(fuel.squeezeState).toBe("SHORT_SQUEEZE_FUEL");
    expect(fuel.squeezeLongBonus).toBeGreaterThanOrEqual(12);

    const trap = classifySqueezeSignal({ priceChg24hPct: 4.0, oiChange4hPct: 5.0, fundingPct: 0.06 });
    expect(trap.squeezeState).toBe("LONG_CROWD_TRAP");
    expect(trap.squeezeLongBonus).toBeLessThan(0);

    const missing = classifySqueezeSignal({ priceChg24hPct: 4.0, oiChange4hPct: 5.0, fundingPct: null });
    expect(missing.squeezeState).toBe("NEUTRAL");

    const alpha = computeIdiosyncraticAlpha({ symbol: "SOL", change24hPct: 8.0, btcChange24hPct: 2.0, atr4hPct: 3.0 });
    expect(alpha).toBeGreaterThan(0.7);
  });
});
