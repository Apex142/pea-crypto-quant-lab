import { describe, expect, it } from "vitest";
import { assessPreTradeExecutionCost } from "../src/lib/crypto/quant/execution-cost-guard";
import { computePortfolioRiskBudget } from "../src/lib/crypto/quant/portfolio-risk-budget";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/live-autopilot";
import type { PaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";

function makeSig(overrides: Partial<IntradayBreakoutSignal> = {}): IntradayBreakoutSignal {
  return {
    assetKey: "crypto:SOL",
    symbol: "SOL",
    binanceSymbol: "SOLUSDT",
    priceUsd: 140,
    change24hPct: 3.5,
    quoteVolume24hUsd: 400_000_000,
    rvol1h: 1.8,
    rsi15m: 60,
    aboveVwap15m: true,
    atr4hPct: 3.2,
    aboveEma50_4h: true,
    breakout4h: true,
    breakdown4h: false,
    chandelierStop4h: 133,
    chandelierShortStop4h: 147,
    explosiveScore: 70,
    shortScore: 15,
    action: "BUY_BREAKOUT",
    reason: "test",
    ...overrides,
  };
}

function makePort(overrides: Partial<PaperPortfolioProjection> = {}): PaperPortfolioProjection {
  return {
    cashUsd: 70,
    initialVirtualEquityUsd: 100,
    totalFeesUsd: 0.3,
    realizedPnlUsd: -2,
    positionsValueUsd: 28,
    totalEquityUsd: 98,
    unrealizedPnlUsd: 0,
    drawdownFromInitialPct: -2.0,
    drawdownPauseActive: false,
    invariantBalanced: true,
    positions: [],
    ...overrides,
  };
}

describe("Codex Top-Tier Institutional Guards (Execution Cost & Portfolio Risk Budget)", () => {
  it("1. Rejects illiquid trades with live Binance spread > 35 bps and prices real round-trip friction C_RT", () => {
    const illiquid = assessPreTradeExecutionCost({
      signal: makeSig({ symbol: "LOWCAP", quoteVolume24hUsd: 6_000_000 }),
      side: "LONG",
      orderBook: { bidAskImbalance: 0.2, spreadBps: 48, top20BidUsd: 5000, top20AskUsd: 3500 },
      mlActive: true,
      expectedRawReturnPct: 2.0,
    });
    expect(illiquid.allowed).toBe(false);
    expect(illiquid.reason).toContain("Spread Binance trop large");

    const liquid = assessPreTradeExecutionCost({
      signal: makeSig({ symbol: "SOL", quoteVolume24hUsd: 500_000_000 }),
      side: "LONG",
      orderBook: { bidAskImbalance: 0.3, spreadBps: 2, top20BidUsd: 500_000, top20AskUsd: 300_000 },
      fundingPct: 0.01,
      mlActive: true,
      expectedRawReturnPct: 1.8,
    });
    expect(liquid.allowed).toBe(true);
    expect(liquid.estimatedRoundTripCostPct).toBeGreaterThan(0.22);
    expect(liquid.estimatedRoundTripCostPct).toBeLessThan(0.45);
  });

  it("rejects a profitable-looking signal when estimated round-trip friction consumes its return", () => {
    const marginal = assessPreTradeExecutionCost({
      signal: makeSig({ symbol: "SOL", quoteVolume24hUsd: 40_000_000 }),
      side: "SHORT", mlActive: true, expectedRawReturnPct: -0.25,
    });
    expect(marginal.estimatedRoundTripCostPct).toBeGreaterThan(0.25);
    expect(marginal.allowed).toBe(false);
  });

  it("2. Continuous Drawdown Throttle g(D) runs 1.0x below 6% DD, ramps down at 10% DD, and trips Circuit Breaker at 15% DD", () => {
    const healthy = computePortfolioRiskBudget({
      portfolio: makePort({ drawdownFromInitialPct: -3.2 }),
      sigBySym: new Map(),
      candidateAtr4hPct: 2.5,
      candidateWeightFrac: 0.25,
    });
    expect(healthy.drawdownThrottle).toBe(1.0);
    expect(healthy.circuitBreakerActive).toBe(false);

    const midDd = computePortfolioRiskBudget({
      portfolio: makePort({ drawdownFromInitialPct: -10.5 }),
      sigBySym: new Map(),
      candidateAtr4hPct: 2.5,
      candidateWeightFrac: 0.25,
    });
    expect(midDd.drawdownThrottle).toBeLessThan(0.8);
    expect(midDd.drawdownThrottle).toBeGreaterThan(0.35);
    expect(midDd.circuitBreakerActive).toBe(false);

    const recovery = computePortfolioRiskBudget({
      portfolio: makePort({ drawdownFromInitialPct: -15.4 }),
      sigBySym: new Map(),
    });
    expect(recovery.drawdownThrottle).toBe(0.25);
    expect(recovery.circuitBreakerActive).toBe(false);

    const breaker = computePortfolioRiskBudget({
      portfolio: makePort({ drawdownFromInitialPct: -28.5 }),
      sigBySym: new Map(),
    });
    expect(breaker.drawdownThrottle).toBe(0);
    expect(breaker.circuitBreakerActive).toBe(true);
  });

  it("3. Correlated Portfolio Vol Scalar m_t scales down size when holding multiple high-ATR correlated alts", () => {
    const highVolSig = makeSig({ symbol: "PEPE", atr4hPct: 8.5 });
    const highVolSig2 = makeSig({ symbol: "DOGE", atr4hPct: 8.0 });
    const budget = computePortfolioRiskBudget({
      portfolio: makePort({
        drawdownFromInitialPct: -1.0,
        positions: [
          { assetKey: "crypto:PEPE", symbol: "PEPE", direction: "LONG", qty: 1, qtyAtomic: "1", avgEntryPriceUsd: 1, lastPriceUsd: 1, marketValueUsd: 35, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, weightPct: 35, stopLossUsd: 0.9, takeProfitUsd: null },
          { assetKey: "crypto:DOGE", symbol: "DOGE", direction: "LONG", qty: 1, qtyAtomic: "1", avgEntryPriceUsd: 1, lastPriceUsd: 1, marketValueUsd: 30, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, weightPct: 30, stopLossUsd: 0.9, takeProfitUsd: null },
        ],
      }),
      sigBySym: new Map([["PEPE", highVolSig], ["DOGE", highVolSig2]]),
      candidateAtr4hPct: 8.5,
      candidateWeightFrac: 0.30,
      candidateSide: "LONG",
    });
    expect(budget.estimatedPortfolioDailyVolPct).toBeGreaterThan(3.2);
    expect(budget.correlatedVolScalar).toBeLessThan(0.85);
    expect(budget.combinedRiskScalar).toBeLessThan(0.85);
  });
});
