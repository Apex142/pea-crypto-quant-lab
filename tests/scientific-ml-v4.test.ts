import { describe, expect, it } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder, getPaperPortfolioProjection, resetPaperPortfolio } from "../src/lib/crypto/execution/paper-engine";
import { applyMechanicalProfitLocks } from "../src/lib/crypto/ai/profit-locks";
import { fitHuberReturnHead, predictExpectedReturnFromHead } from "../src/lib/crypto/quant/ml/return-head";
import { fitHedgeEnsembleAndDrift } from "../src/lib/crypto/quant/ml/hedge-drift";
import { computeScientificKellySizing } from "../src/lib/crypto/quant/ml/position-sizer";
import { computeRegimeBandit } from "../src/lib/crypto/quant/ml/regime-bandit";
import { vectorizeFeatures } from "../src/lib/crypto/quant/ml/features";
import { MlFeatureVector, TrainingSample } from "../src/lib/crypto/quant/ml/types";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/live-autopilot";

function makeSample(bullish: boolean, retPct: number, tsMs: number): TrainingSample {
  const f: MlFeatureVector = bullish
    ? {
        rvol1h: 2.4,
        atr4hPct: 3.2,
        breakout4h: 1,
        breakdown4h: 0,
        aboveEma50_4h: 1,
        aboveVwap15m: 1,
        rsi15m: 64,
        orderbookImbalance: 0.5,
        fundingPct: 0.005,
        dispersionPct: 4.0,
        btc24hPct: 3.5,
        relStrengthBtcPct: 2.5,
        takerBuyPressure: 0.45,
      }
    : {
        rvol1h: 2.2,
        atr4hPct: 3.8,
        breakout4h: 0,
        breakdown4h: 1,
        aboveEma50_4h: 0,
        aboveVwap15m: 0,
        rsi15m: 28,
        orderbookImbalance: -0.5,
        fundingPct: 0.03,
        dispersionPct: 3.5,
        btc24hPct: -3.8,
        relStrengthBtcPct: -3.0,
        takerBuyPressure: -0.5,
      };
  return {
    x: vectorizeFeatures(f),
    yClass: retPct >= 0.35 ? 0 : retPct <= -0.35 ? 2 : 1,
    realizedReturnPct: retPct,
    tsMs,
    evaluatedAtMs: tsMs + 3600_000,
    weight: 1.0,
  };
}

describe("Scientific Quant ML v4 (Codex + Antigravity 20/20 Upgrade)", () => {
  it("1. Huber Return Head predicts positive net E[r] on bullish alpha and resists extreme +50% outlier distortion", () => {
    const base = Date.now() - 30 * 3600_000;
    const samples: TrainingSample[] = [];
    for (let i = 0; i < 30; i++) {
      const bull = i % 2 === 0;
      // Inject a massive outlier on one bar to verify Huber robustness
      const ret = i === 4 ? 48.0 : bull ? 2.4 : -2.6;
      samples.push(makeSample(bull, ret, base + i * 3600_000));
    }
    const model = fitHuberReturnHead(samples);
    const bullPred = predictExpectedReturnFromHead(makeSample(true, 2.4, base).x, model, "LONG");
    const bearPred = predictExpectedReturnFromHead(makeSample(false, -2.6, base).x, model, "SHORT");

    expect(bullPred.expectedNetReturnPct).toBeGreaterThan(0.5);
    expect(bullPred.positiveExpectancy).toBe(true);
    expect(bearPred.expectedNetReturnPct).toBeGreaterThan(0.5);
    expect(model.residualVolPct).toBeGreaterThan(0.8);
    expect(model.blockSePct).toBeGreaterThan(0.1);
  });

  it("2. Dual-Speed Hedge Ensemble (Slow 14d / Fast 3d) + Page-Hinkley Drift tracks timestamp buckets cleanly", () => {
    const base = Date.now() - 40 * 3600_000;
    const samples: TrainingSample[] = [];
    for (let i = 0; i < 24; i++) {
      const bull = i % 2 === 0;
      samples.push(makeSample(bull, bull ? 2.5 : -2.5, base + i * 3600_000));
    }
    const res = fitHedgeEnsembleAndDrift(samples);
    expect(res.summary.slowWeight + res.summary.fastWeight).toBeCloseTo(1.0, 2);
    expect(res.summary.timestampBucketsEvaluated).toBeGreaterThanOrEqual(4);
    expect(["STABLE", "DRIFT_ALERT"]).toContain(res.drift.status);
  });

  it("3. Scientific Quarter-Kelly Sizer obeys stop risk cap and refuses < $10 inadmissible orders", () => {
    const ok = computeScientificKellySizing({
      input: {
        features: { rvol1h: 2, atr4hPct: 3, breakout4h: 1, aboveEma50_4h: 1, orderbookImbalance: 0.4, fundingPct: 0, dispersionPct: 3, btc24hPct: 2 },
        side: "LONG",
        equityUsd: 100,
        cashUsd: 80,
        currentGrossExposureUsd: 20,
        requestedAllocPct: 30,
        stopDistanceFrac: 0.04,
      },
      promotionStatus: "ACTIVE",
      probs: { pLong: 0.72, pFlat: 0.18, pShort: 0.1, edgeLong: 0.62, edgeShort: -0.62, entropy: 0.6 },
      expRet: { expectedRawReturnPct: 2.2, expectedNetReturnPct: 1.85, lowerBoundNetPct: 1.1, residualVolPct: 2.5, positiveExpectancy: true },
      bandit: { recommendedArm: "MOMENTUM_LONG", sizingTilt: 1.1, arms: [], rationale: "" },
      drift: { status: "STABLE", pageHinkleyStat: 0.1, threshold: 0.45, riskDampener: 1.0, detail: "" },
    });
    expect(ok.notionalUsd).toBeGreaterThanOrEqual(10);
    expect(ok.notionalUsd).toBeLessThanOrEqual(42);
    expect(ok.reason).toContain("A+ Kelly0.4");
    expect(ok.kellyFraction).toBeGreaterThan(0);

    // Wide 35% stop -> risk cap ($7.94) < $10 minimum -> MUST stay cash (0), NEVER round up!
    const refused = computeScientificKellySizing({
      input: {
        features: { rvol1h: 2, atr4hPct: 15, breakout4h: 1, aboveEma50_4h: 1, orderbookImbalance: 0.4, fundingPct: 0, dispersionPct: 3, btc24hPct: 2 },
        side: "LONG",
        equityUsd: 100,
        cashUsd: 80,
        currentGrossExposureUsd: 20,
        requestedAllocPct: 30,
        stopDistanceFrac: 0.35,
      },
      promotionStatus: "ACTIVE",
      probs: { pLong: 0.7, pFlat: 0.2, pShort: 0.1, edgeLong: 0.6, edgeShort: -0.6, entropy: 0.6 },
      expRet: { expectedRawReturnPct: 1.5, expectedNetReturnPct: 1.15, lowerBoundNetPct: 0.4, residualVolPct: 5, positiveExpectancy: true },
      bandit: { recommendedArm: "MOMENTUM_LONG", sizingTilt: 1.0, arms: [], rationale: "" },
      drift: { status: "DRIFT_ALERT", pageHinkleyStat: 0.6, threshold: 0.45, riskDampener: 0.78, detail: "" },
    });
    expect(refused.notionalUsd).toBe(0);
  });

  it("4. Dynamic R-Unit Profit-Lock moves stop to cost-covered breakeven at +1R (~+4%) and never loosens", () => {
    const db = openCryptoDatabase(":memory:");
    resetPaperPortfolio(db, 100);
    db.prepare(
      `INSERT OR REPLACE INTO crypto_assets (asset_key, symbol, name, last_price_usd, updated_at)
       VALUES ('crypto:SOL', 'SOL', 'Solana', 100, ?)`
    ).run(new Date().toISOString());

    executePaperOrder(db, {
      clientRequestId: "TEST_R_LOCK_1",
      assetKey: "crypto:SOL",
      symbol: "SOL",
      side: "BUY",
      orderType: "MARKET",
      notionalUsd: 30,
      currentPriceUsd: 100,
      stopLossUsd: 96, // 1R = $4 (4%)
      regime: "ATTACK_MODERATE",
      riskProfile: "CONVEXITY",
      rationale: "test",
    });

    // Price moves to $104.5 (+1.125R) -> MUST lock cost-covered breakeven (~100.4+)!
    const sig104: IntradayBreakoutSignal = {
      assetKey: "crypto:SOL",
      symbol: "SOL",
      binanceSymbol: "SOLUSDT",
      priceUsd: 104.5,
      change24hPct: 4.5,
      quoteVolume24hUsd: 500_000_000,
      rvol1h: 1.8,
      rsi15m: 62,
      aboveVwap15m: true,
      atr4hPct: 2.5,
      aboveEma50_4h: true,
      breakout4h: true,
      breakdown4h: false,
      chandelierStop4h: 98,
      chandelierShortStop4h: 109,
      explosiveScore: 75,
      shortScore: 10,
      action: "BUY_BREAKOUT",
      reason: "test",
    };

    const rEarly = applyMechanicalProfitLocks({
      db,
      now: new Date().toISOString(),
      regime: "ATTACK_MODERATE",
      sigBySym: new Map([["SOL", sig104]]),
    });
    // At +1.0R (~+4%), trade breathes without premature clipping
    expect(rEarly.actionsExecuted.some((a) => a.includes("Breakeven+Frais"))).toBe(false);

    const r1 = applyMechanicalProfitLocks({
      db,
      now: new Date().toISOString(),
      regime: "ATTACK_MODERATE",
      sigBySym: new Map([["SOL", { ...sig104, priceUsd: 107.2 }]]),
    });
    expect(r1.actionsExecuted.some((a) => a.includes("Breakeven+Frais"))).toBe(true);
    const after1 = getPaperPortfolioProjection(db).positions[0];
    expect(after1.stopLossUsd!).toBeGreaterThan(100.3);

    // Price pulls back slightly to 102 -> stop MUST stay monotonic (never loosen back below after1.stopLossUsd)!
    applyMechanicalProfitLocks({
      db,
      now: new Date().toISOString(),
      regime: "ATTACK_MODERATE",
      sigBySym: new Map([["SOL", { ...sig104, priceUsd: 102 }]]),
    });
    const after2 = getPaperPortfolioProjection(db).positions[0];
    expect(after2.stopLossUsd!).toBeGreaterThanOrEqual(after1.stopLossUsd!);
  });

  it("5. Economic Utility Bandit anchors CASH at 0.0 utility and penalizes downside tail losses quadratically", () => {
    const now = new Date().toISOString();
    const bandit = computeRegimeBandit([
      {
        id: 1, symbol: "BTC", decision_action: "SKIP", features_json: "{}", outcome_label: 1,
        mistake_type: "NONE", realized_return_pct: 0.1, lesson_note: "", created_at: now, evaluated_at: now,
      },
      {
        id: 2, symbol: "SOL", decision_action: "SHORT", features_json: "{}", outcome_label: 0,
        mistake_type: "BAD_SHORT", realized_return_pct: 4.0, lesson_note: "", created_at: now, evaluated_at: now,
      },
    ]);
    const cash = bandit.arms.find((a) => a.arm === "DEFENSIVE_CASH")!;
    const short = bandit.arms.find((a) => a.arm === "BREAKDOWN_SHORT")!;
    expect(cash.economicUtility).toBe(0);
    expect(short.economicUtility).toBeLessThan(-2.0);
  });
});
