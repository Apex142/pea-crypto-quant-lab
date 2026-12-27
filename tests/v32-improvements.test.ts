import { describe, expect, it, vi } from "vitest";
import { isInstitutionalSpotUsdtSymbol, isUsdPeggedStablecoin } from "../src/lib/crypto/execution/binance-universe";
import { computeEarlyBreakout15m } from "../src/lib/crypto/quant/early-breakout";
import { recentDirectionalEvidence } from "../src/lib/crypto/quant/realized-entry-policy";
import { appendAdvisoryReview } from "../src/lib/crypto/ai/operational-brain";
import { compute30DayOperationalTracker } from "../src/lib/crypto/execution/tracker-30d";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { getPaperPortfolioProjection, executePaperOrder } from "../src/lib/crypto/execution/paper-engine";
import { getActiveExchangeVenue, setActiveExchangeVenue } from "../src/lib/crypto/execution/exchange-venues";
import { assessPreTradeExecutionCost } from "../src/lib/crypto/quant/execution-cost-guard";
import type { TradingBrainChain } from "../src/lib/crypto/ai/brains/brain-chain";
import type { AutonomousDecisionOutput, BrainExecutionContext } from "../src/lib/crypto/ai/brains/types";

describe("V3.2 improvements: universe, early breakout, recovery segmentation, Gemini & tracker", () => {
  it("excludes stablecoins and tokenized stocks/ETFs while keeping real cryptos", () => {
    expect(isInstitutionalSpotUsdtSymbol("RWUSDUSDT", 20e6, 5000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("UUSDT", 20e6, 5000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("EWYBUSDT", 20e6, 5000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("ORCLBUSDT", 20e6, 5000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("SOXSBUSDT", 20e6, 5000)).toBe(false);
    expect(isInstitutionalSpotUsdtSymbol("BNBUSDT", 50e6, 50000)).toBe(true);
    expect(isUsdPeggedStablecoin(1.0005, 1.002, 0.999)).toBe(true);
    expect(isUsdPeggedStablecoin(1.01, 1.08, 0.96)).toBe(false);
  });

  it("detects early 4h/15m breakouts with volume expansion and rejects parabolic overextension", () => {
    const base = Array.from({ length: 34 }, (_, i) => [
      i * 900_000, "100", "101", "99", "100", "1000", i * 900_000 + 899_999,
    ]);
    // Breakout bar: closes at 101.8 (above H=101), 2.5x volume, accelerating
    const earlyBars = [...base, [34 * 900_000, "100.2", "102.0", "100.0", "101.8", "2500", 34 * 900_000 + 899_999]];
    const early = computeEarlyBreakout15m(earlyBars, 101.9);
    expect(early.earlyBreakout15m).toBe(true);
    expect(early.isOverextended15m).toBe(false);

    // Overextended spike: price 105 is > 1.2 * ATR_15m (~2) above H=101
    const extended = computeEarlyBreakout15m(earlyBars, 105.0);
    expect(extended.isOverextended15m).toBe(true);
    expect(extended.earlyBreakout15m).toBe(false);
  });

  it("segments recentDirectionalEvidence to governed trades once present", () => {
    const now = Date.parse("2026-12-27T12:00:00Z");
    const oldGemini = Array.from({ length: 15 }, (_, i) => ({
      symbol: "SOL", direction: "LONG" as const,
      openedAt: new Date(now - (10 - i * 0.1) * 86_400_000).toISOString(),
      closedAt: new Date(now - (9 - i * 0.1) * 86_400_000).toISOString(),
      netUsd: -1, feesUsd: 0.05, brain: "GEMINI_GEMINI-3.5-FLASH-LITE",
    }));
    const governed = [{
      symbol: "ETH", direction: "LONG" as const,
      openedAt: new Date(now - 3600_000).toISOString(),
      closedAt: new Date(now - 1800_000).toISOString(),
      netUsd: 0.5, feesUsd: 0.02, brain: "QUANT_GOVERNED_V3",
    }];
    expect(recentDirectionalEvidence(oldGemini, "LONG", now).weak).toBe(true);
    expect(recentDirectionalEvidence([...oldGemini, ...governed], "LONG", now).weak).toBe(false);
  });

  it("emits explicit advisory status when Gemini fails instead of failing silently", async () => {
    const events: string[] = [];
    const chain = {
      execute: vi.fn(async () => { throw new Error("Cadence Gemini priority protégée"); }),
    } as unknown as TradingBrainChain;
    const output: AutonomousDecisionOutput = {
      mascot_one_liner: "ok", market_thesis: "test", sector_rotation_view: "test",
      self_critique: "base", regime_assessment: "ATTACK_MODERATE", decisions: [],
    };
    const ctx = {
      prompt: "test", regime: "ATTACK_MODERATE", dispersionPct: 2, btcChange24hPct: 1,
      signals: [], portfolio: { cashUsd: 100, positions: [] },
      emit: (_step: string, detail: string) => events.push(detail),
    } as unknown as BrainExecutionContext;
    const res = await appendAdvisoryReview(chain, "GEMINI", ctx, output);
    expect(res).toBeNull();
    expect(events.some((e) => e.includes("Cadence Gemini priority protégée"))).toBe(true);
  });

  it("reports accurate verdictReason in 30-day tracker instead of hardcoded >= 30%", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const proj = getPaperPortfolioProjection(db);
      const tracker = compute30DayOperationalTracker(db, { ...proj, drawdownFromInitialPct: -16.6, totalEquityUsd: 83.4 });
      expect(tracker.verdict).toBe("AJUSTEMENT_REQUIS");
      expect(tracker.verdictReason).toContain("−15 %");
      expect(tracker.verdictReason).not.toContain("30 %");
    } finally {
      db.close();
    }
  });

  it("enforces real EU MiCA venue rules (OKX 20bps Spot-only & Kraken $10 min)", () => {
    const db = openCryptoDatabase(":memory:");
    try {
      const okx = setActiveExchangeVenue(db, "OKX_EUROPE_SPOT");
      expect(getActiveExchangeVenue(db).id).toBe("OKX_EUROPE_SPOT");
      expect(okx.takerFeeBps).toBe(20);
      expect(okx.allowShort).toBe(false);
      expect(() =>
        executePaperOrder(db, {
          clientRequestId: "TEST_SHORT_OKX", assetKey: "crypto:BTC", symbol: "BTC",
          side: "SHORT", orderType: "MARKET", notionalUsd: 10, currentPriceUsd: 50_000,
        })
      ).toThrow(/SHORT interdit/);

      const buyRes = executePaperOrder(db, {
        clientRequestId: "TEST_BUY_OKX", assetKey: "crypto:BTC", symbol: "BTC",
        side: "BUY", orderType: "MARKET", notionalUsd: 20, currentPriceUsd: 50_000, stopLossUsd: 48_000, riskProfile: "CONVEXITY",
      });
      // 20 bps taker on $20 = ~$0.04 fee
      expect(buyRes.feeUsd).toBeGreaterThanOrEqual(0.035);

      const kraken = setActiveExchangeVenue(db, "KRAKEN_PRO_SPOT");
      expect(kraken.minOrderUsd).toBe(10);
      expect(() =>
        executePaperOrder(db, {
          clientRequestId: "TEST_MIN_KRAKEN", assetKey: "crypto:ETH", symbol: "ETH",
          side: "BUY", orderType: "MARKET", notionalUsd: 6, currentPriceUsd: 2_000,
        })
      ).toThrow(/10 \$/);

      const costKraken = assessPreTradeExecutionCost({
        signal: {
          assetKey: "crypto:BTC", symbol: "BTC", binanceSymbol: "BTCUSDT", priceUsd: 50_000, change24hPct: 2,
          quoteVolume24hUsd: 500e6, rvol1h: 1.5, rsi15m: 60, aboveVwap15m: true, atr4hPct: 2, aboveEma50_4h: true,
          breakout4h: true, breakdown4h: false, chandelierStop4h: 48_000, chandelierShortStop4h: 52_000,
          explosiveScore: 80, shortScore: 10, action: "BUY_BREAKOUT", reason: "ok",
        },
        side: "LONG", mlActive: false, expectedRawReturnPct: 0, takerFeeBps: 40, allowShort: false,
      });
      expect(costKraken.estimatedRoundTripCostPct).toBeGreaterThanOrEqual(0.9);
      expect(costKraken.fundingCarryPct).toBe(0);
    } finally {
      db.close();
    }
  });
});
