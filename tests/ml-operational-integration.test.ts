import { describe, expect, it, vi } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder, getPaperPortfolioProjection } from "../src/lib/crypto/execution/paper-engine";
import { executeValidatedDecisions } from "../src/lib/crypto/ai/risk-guards";
import { buildOptimizedAiDossier } from "../src/lib/crypto/ai/dossier-builder";
import { recordCycleMlExperiences, serializeMlSummary } from "../src/lib/crypto/ai/cycle-repo";
import { trainOnlineMlModel } from "../src/lib/crypto/quant/online-ml";
import type { IntradayBreakoutSignal } from "../src/lib/crypto/execution/live-autopilot";
import type { AutonomousDecisionOutput } from "../src/lib/crypto/ai/brains/types";

const feature = { rvol1h: 2, atr4hPct: 3, breakout4h: 1, aboveEma50_4h: 1, aboveVwap15m: 1,
  orderbookImbalance: 0.4, fundingPct: 0, dispersionPct: 3, btc24hPct: 2,
  relStrengthBtcPct: 6, takerBuyPressure: 0.4, trendRegimeInteraction: 0.5 };
function fixture() {
  const db = openCryptoDatabase(":memory:");
  const asset = db.prepare("SELECT asset_key FROM crypto_assets WHERE symbol='SOL'").get() as { asset_key: string };
  db.prepare("UPDATE crypto_assets SET last_price_usd=100,updated_at=? WHERE asset_key=?")
    .run(new Date().toISOString(), asset.asset_key);
  const signal: IntradayBreakoutSignal = { assetKey: asset.asset_key, symbol: "SOL", binanceSymbol: "SOLUSDT",
    priceUsd: 100, change24hPct: 4, quoteVolume24hUsd: 500_000_000, rvol1h: 2, rsi15m: 60,
    aboveVwap15m: true, atr4hPct: 3, aboveEma50_4h: true, breakout4h: false, breakdown4h: false,
    chandelierStop4h: 96, chandelierShortStop4h: 104, explosiveScore: 65, shortScore: 10,
    action: "BUY_BREAKOUT", reason: "Tendance confirmée" };
  const model = trainOnlineMlModel(db);
  const decision: AutonomousDecisionOutput = { mascot_one_liner: "Signal confirmé", market_thesis: "Tendance confirmée",
    sector_rotation_view: "Rotation sectorielle", self_critique: "Contrôles mécaniques", regime_assessment: "ATTACK_MODERATE",
    decisions: [{ action: "BUY", symbol: "SOL", allocation_pct: 20, conviction_0_100: 75,
      quant_reason: "Tendance confirmée", news_factor: "Neutre" }] };
  return { db, asset, signal, model, decision };
}

describe("Operational ML integration", () => {
  it("executes a valid mechanical entry in SHADOW despite a losing candidate bandit and toxic predictions", () => {
    const { db, signal, model, decision } = fixture();
    const toxic = { ...model, predictProbs: vi.fn(() => { throw new Error("Unpromoted prediction used"); }),
      predictExpectedReturn: vi.fn(() => { throw new Error("Unpromoted return used"); }),
      computeKellySizing: vi.fn(() => { throw new Error("Unpromoted sizer used"); }),
      bandit: { recommendedArm: "DEFENSIVE_CASH" as const, sizingTilt: 0.1, rationale: "Candidate",
        arms: [{ arm: "MOMENTUM_LONG" as const, pulls: 100, discountedWinRatePct: 0,
          avgNetReturnPct: -10, economicUtility: -10, ucbScore: 0 }] } };
    const result = executeValidatedDecisions({ db, aiOut: decision, brainUsed: "TEST", sigBySym: new Map([["SOL", signal]]),
      orderBooks: new Map(), mlModel: toxic, currentFearGreed: 50, btcChange24hPct: 2, getFeatures: () => feature });
    expect(result.ordersExecuted).toBe(1);
    expect(getPaperPortfolioProjection(db).positions.length).toBe(1);
    expect(toxic.computeKellySizing).not.toHaveBeenCalled();
    expect(toxic.predictProbs).not.toHaveBeenCalled();
    expect(toxic.predictExpectedReturn).not.toHaveBeenCalled();
    db.close();
  });

  it("uses the admissible size in the autonomous cycle without raising it to the opening floor", () => {
    for (const alloc of [0, 4.99, 5, 6.90, 8.31]) {
      const { db, signal, model, decision } = fixture();
      decision.decisions[0].allocation_pct = alloc;
      const result = executeValidatedDecisions({ db, aiOut: decision, brainUsed: "TEST",
        sigBySym: new Map([["SOL", signal]]), orderBooks: new Map(), mlModel: model,
        currentFearGreed: 50, getFeatures: () => feature });
      try {
        expect(result.ordersExecuted).toBe(alloc < 5 ? 0 : 1);
        const order = db.prepare("SELECT requested_notional_usd, fee_usd FROM paper_orders").get();
        if (alloc < 5) {
          expect(result.actionsExecuted.join(" ")).toContain("Taille");
          expect(order).toBeUndefined();
        } else {
          expect(order).toMatchObject({ requested_notional_usd: alloc });
          expect(order).toHaveProperty("fee_usd", expect.closeTo(alloc * 0.001, 4));
        }
        expect(getPaperPortfolioProjection(db).cashUsd).toBeCloseTo(alloc < 5 ? 100 : 100 - alloc, 2);
      } finally { db.close(); }
    }
  });

  it("does not feed SHADOW probabilities or learned mistake advice to the LLM", () => {
    const { db, signal, model } = fixture();
    const spy = vi.fn(() => { throw new Error("Shadow leaked to prompt"); });
    const result = buildOptimizedAiDossier({ db, portfolio: getPaperPortfolioProjection(db), regime: "ATTACK_MODERATE",
      dispersionPct: 3, btcChange24hPct: 2, signals: [signal], mlModel: { ...model, predictProbs: spy,
        recentMistakes: [{ id: 1, symbol: "SOL", action: "BUY", mistakeType: "BAD_BUY", returnPct: -2,
          lesson: "CANDIDATE_LESSON_SENTINEL", createdAt: new Date().toISOString() }] } });
    expect(spy).not.toHaveBeenCalled();
    expect(result.dossier.candidates[0].mlProbs).toBeNull();
    expect(result.prompt).not.toContain("CANDIDATE_LESSON_SENTINEL");
    db.close();
  });

  it("uses identical canonical features for ACTIVE dossier probabilities and runtime decisions", () => {
    const { db, signal, model } = fixture();
    const spy = vi.fn(model.predictProbs);
    buildOptimizedAiDossier({ db, portfolio: getPaperPortfolioProjection(db), regime: "ATTACK_MODERATE",
      dispersionPct: 3, btcChange24hPct: 2, signals: [signal], getFeatures: () => feature,
      mlModel: { ...model, promotionStatus: "ACTIVE", predictProbs: spy } });
    expect(spy).toHaveBeenCalledWith(feature);
    db.close();
  });

  it("records candidate forecasts and execution status without misrepresenting an intent as a fill", () => {
    const { db, signal, model, decision } = fixture();
    const createdAt = new Date(Date.now() - 1000).toISOString();
    const record = () => recordCycleMlExperiences({ db, topCandidates: [signal], aiOut: decision,
      postProj: getPaperPortfolioProjection(db), brainUsed: "TEST", mlModel: model, getFeatures: () => feature, createdAt });
    record();
    executePaperOrder(db, { clientRequestId: "INTEGRATION_FILLED_SOL", assetKey: signal.assetKey, symbol: "SOL",
      side: "BUY", orderType: "MARKET", notionalUsd: 20, currentPriceUsd: 100, stopLossUsd: 96, riskProfile: "CONVEXITY" });
    record();
    const rows = db.prepare("SELECT features_json FROM paper_ml_experiences ORDER BY id").all() as { features_json: string }[];
    const [intent, executed] = rows.map((r) => JSON.parse(r.features_json));
    expect(intent._executionStatus).toBe("NOT_EXECUTED");
    expect(executed._executionStatus).toBe("FILLED");
    expect(executed._executionOrderId).toBeGreaterThan(0);
    expect(intent._candidateProbs.pLong).toBeGreaterThan(0);
    expect(intent._modelRecipe).toBe(model.modelVersion);
    expect(serializeMlSummary(model).candidateDiagnostics).toBeDefined();
    db.close();
  });
});
