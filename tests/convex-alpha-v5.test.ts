import { describe, expect, it } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder, getPaperPortfolioProjection, resetPaperPortfolio } from "../src/lib/crypto/execution/paper-engine";
import { rankAlphaCandidates } from "../src/lib/crypto/quant/alpha-ranker";
import { checkSectorDiversification, computeLiveQuantMetrics, passesTurnoverHysteresis } from "../src/lib/crypto/quant/portfolio-optimizer";
import { runConvexityAccelerator } from "../src/lib/crypto/quant/convexity-accelerator";
import { recordShadowBlockedExperience } from "../src/lib/crypto/quant/ml/counterfactual-tracker";
import { autoTuneHyperparams } from "../src/lib/crypto/quant/ml/meta-tuner";
import { evaluateMaturedMlExperiences, trainOnlineMlModel } from "../src/lib/crypto/quant/online-ml";
import { vectorizeFeatures } from "../src/lib/crypto/quant/ml/features";
import { MlFeatureVector, TrainingSample } from "../src/lib/crypto/quant/ml/types";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/live-autopilot";

function sig(overrides: Partial<IntradayBreakoutSignal>): IntradayBreakoutSignal {
  return {
    assetKey: "crypto:SOL",
    symbol: "SOL",
    binanceSymbol: "SOLUSDT",
    priceUsd: 100,
    change24hPct: 5.0,
    quoteVolume24hUsd: 600_000_000,
    rvol1h: 2.0,
    rsi15m: 62,
    aboveVwap15m: true,
    atr4hPct: 3.0,
    aboveEma50_4h: true,
    breakout4h: true,
    breakdown4h: false,
    chandelierStop4h: 94,
    chandelierShortStop4h: 106,
    explosiveScore: 70,
    shortScore: 10,
    takerBuyPressure: 0.4,
    action: "BUY_BREAKOUT",
    reason: "test",
    ...overrides,
  };
}

describe("Convex Alpha v5 — Ranker, Pyramiding, Sector Diversification, Meta-Tuner & Shadow Counterfactuals", () => {
  it("1. Alpha Ranker promotes high relative-strength + positive taker-flow leader above laggards", () => {
    const leader = sig({ symbol: "ENA", change24hPct: 8.5, explosiveScore: 64, takerBuyPressure: 0.55 });
    const laggard = sig({ symbol: "ADA", change24hPct: 0.5, explosiveScore: 65, takerBuyPressure: -0.35 });
    const ranked = rankAlphaCandidates({ signals: [laggard, leader], btcChange24hPct: 2.0 });
    expect(ranked[0].signal.symbol).toBe("ENA");
    expect(ranked[0].relStrengthBtcPct).toBeCloseTo(6.5, 1);
  });

  it("2. Sector Diversification blocks 3rd position in same sector and Hysteresis blocks marginal churn", () => {
    const positions = [
      { assetKey: "crypto:PEPE", symbol: "PEPE", direction: "LONG" as const, qty: 1, qtyAtomic: "1", avgEntryPriceUsd: 1, lastPriceUsd: 1, marketValueUsd: 25, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, weightPct: 25, stopLossUsd: 0.9, takeProfitUsd: null },
      { assetKey: "crypto:DOGE", symbol: "DOGE", direction: "LONG" as const, qty: 1, qtyAtomic: "1", avgEntryPriceUsd: 1, lastPriceUsd: 1, marketValueUsd: 25, unrealizedPnlUsd: 0, unrealizedPnlPct: 0, weightPct: 25, stopLossUsd: 0.9, takeProfitUsd: null },
    ];
    expect(checkSectorDiversification(positions, "WIF", 2).allowed).toBe(false);
    expect(checkSectorDiversification(positions, "SOL", 2).allowed).toBe(true);
    expect(passesTurnoverHysteresis({ mlActive: true, expectedNetReturnPct: -0.25, probEdge: 0.05 }).passed).toBe(false);
    expect(passesTurnoverHysteresis({ mlActive: true, expectedNetReturnPct: 1.1, probEdge: 0.35 }).passed).toBe(true);
  });

  it("3. Convexity Accelerator pyramids +12% onto a proven +2R winner with breakeven already locked", () => {
    const db = openCryptoDatabase(":memory:");
    resetPaperPortfolio(db, 100);
    const now = new Date().toISOString();
    db.prepare(`INSERT OR REPLACE INTO crypto_assets (asset_key, symbol, name, last_price_usd, updated_at) VALUES ('crypto:SOL', 'SOL', 'Solana', 100, ?)`).run(now);
    executePaperOrder(db, {
      clientRequestId: "OPEN_SOL_RUNNER",
      assetKey: "crypto:SOL",
      symbol: "SOL",
      side: "BUY",
      orderType: "MARKET",
      notionalUsd: 20,
      currentPriceUsd: 100,
      stopLossUsd: 96, // valid initial stop below entry
      regime: "ATTACK_HIGH_DISPERSION",
      riskProfile: "CONVEXITY",
      rationale: "test",
    });
    // Backdate order by 2h so 90m pyramid cooldown is cleared, pump price to +10% (> 2R) & lock breakeven stop
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000).toISOString();
    db.prepare("UPDATE paper_orders SET created_at = ? WHERE symbol = 'SOL'").run(twoHoursAgo);
    db.prepare("UPDATE crypto_assets SET last_price_usd = 110 WHERE asset_key = 'crypto:SOL'").run();
    db.prepare("UPDATE paper_positions SET stop_loss_usd = 100.5 WHERE asset_key = 'crypto:SOL'").run();

    const solSig = sig({ symbol: "SOL", priceUsd: 110, atr4hPct: 3.0, rvol1h: 2.1, aboveEma50_4h: true, aboveVwap15m: true });
    const mlModel = trainOnlineMlModel(db);
    const res = runConvexityAccelerator({
      db,
      regime: "ATTACK_HIGH_DISPERSION",
      btcChange24hPct: 3.0,
      rankedSignals: [solSig],
      sigBySym: new Map([["SOL", solSig]]),
      mlModel: { ...mlModel, promotionStatus: "ACTIVE" },
      getFeatures: () => ({
        rvol1h: 2.1, atr4hPct: 3.0, breakout4h: 1, aboveEma50_4h: 1, orderbookImbalance: 0.4, fundingPct: 0, dispersionPct: 3, btc24hPct: 3,
      }),
    });

    expect(res.ordersExecuted).toBe(1);
    const postPos = getPaperPortfolioProjection(db).positions[0];
    expect(postPos.weightPct).toBeGreaterThan(28);
    // Codex invariant: combined stop MUST cover post-pyramid weighted-average entry (zero combined breakeven loss!)
    expect(postPos.stopLossUsd!).toBeGreaterThan(postPos.avgEntryPriceUsd * 1.003);
  });

  it("4. Shadow Counterfactual Tracker evaluates blocked SHORTs for free and reports saved loss in live quant metrics", () => {
    const db = openCryptoDatabase(":memory:");
    resetPaperPortfolio(db, 100);
    const twoHoursAgo = new Date(Date.now() - 120 * 60_000).toISOString();
    db.prepare(`INSERT OR REPLACE INTO crypto_assets (asset_key, symbol, name, last_price_usd, updated_at) VALUES ('crypto:LINK', 'LINK', 'Chainlink', 105, ?)`).run(new Date().toISOString());

    recordShadowBlockedExperience(db, {
      assetKey: "crypto:LINK",
      symbol: "LINK",
      blockedSide: "SHORT",
      brainUsed: "QUANT_ADAPTATIF_ML",
      entryPriceUsd: 100, // price rallied +5% -> blocked SHORT avoided -5.35% loss!
      features: { rvol1h: 2, atr4hPct: 3, breakout4h: 0, aboveEma50_4h: 0, orderbookImbalance: 0, fundingPct: 0, dispersionPct: 2, btc24hPct: 4 },
      predictedProb: 0.3,
      guardReason: "Anti-Squeeze",
    });
    db.prepare("UPDATE paper_ledger_entries SET created_at = ? WHERE entry_type = 'PAPER_RESET'")
      .run(new Date(Date.now() - 3 * 3600_000).toISOString());
    db.prepare("UPDATE paper_ml_experiences SET created_at = ? WHERE symbol = 'LINK'").run(twoHoursAgo);

    const n = evaluateMaturedMlExperiences(db, 60);
    expect(n).toBe(1);
    const metrics = computeLiveQuantMetrics(db, getPaperPortfolioProjection(db));
    expect(metrics.shadowSavedCount).toBe(1);
    expect(metrics.shadowSavedReturnPct).toBeGreaterThan(4.5);
  });

  it("5. Causal Inner-Fold Auto-Hyperparameter Meta-Tuner tunes L2 & Fast Half-Life cleanly on >= 36 samples", () => {
    const base = Date.now() - 50 * 2 * 3600_000;
    const samples: TrainingSample[] = [];
    for (let i = 0; i < 42; i++) {
      const bull = i % 2 === 0;
      const f: MlFeatureVector = {
        rvol1h: bull ? 2.5 : 2.2, atr4hPct: 3, breakout4h: bull ? 1 : 0, breakdown4h: bull ? 0 : 1,
        aboveEma50_4h: bull ? 1 : 0, aboveVwap15m: bull ? 1 : 0, orderbookImbalance: bull ? 0.5 : -0.5,
        fundingPct: 0, dispersionPct: 3, btc24hPct: bull ? 3 : -3,
      };
      samples.push({
        x: vectorizeFeatures(f), yClass: bull ? 0 : 2, realizedReturnPct: bull ? 2.8 : -2.8,
        tsMs: base + i * 2 * 3600_000, evaluatedAtMs: base + i * 2 * 3600_000 + 3600_000, weight: 1,
      });
    }
    const tuned = autoTuneHyperparams(samples, "ACTIVE");
    expect(tuned.tuned).toBe(true);
    expect([2.5, 4.5, 8.0]).toContain(tuned.l2Fast);
    expect([2, 3, 5]).toContain(tuned.fastHalfLifeDays);
    expect(tuned.innerValBrier).not.toBeNull();
  });
});
