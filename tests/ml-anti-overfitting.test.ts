import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { CRYPTO_SCHEMA_SQL } from "../src/lib/crypto/db/schema";
import {
  computeDirectionalClass,
  evaluateMaturedMlExperiences,
  MlFeatureVector,
  recordMlExperience,
  trainOnlineMlModel,
} from "../src/lib/crypto/quant/online-ml";

function createTestCryptoDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(CRYPTO_SCHEMA_SQL);
  return db;
}

function seedAsset(db: Database.Database, assetKey: string, symbol: string, priceUsd: number): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO crypto_assets (asset_key, symbol, name, last_price_usd, updated_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(assetKey, symbol, symbol, priceUsd, now);
}

// Deterministic PRNG (Mulberry32) so tests are 100% reproducible
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function insertEvaluatedExp(
  db: Database.Database,
  params: {
    symbol: string;
    action: string;
    features: MlFeatureVector;
    realizedReturnPct: number;
    createdAtIso: string;
    outcomeLabel?: number;
    mistakeType?: string;
  }
) {
  db.prepare(
    `INSERT INTO paper_ml_experiences
     (asset_key, symbol, decision_action, brain_used, entry_price_usd, features_json, predicted_prob,
      created_at, evaluated_at, realized_price_usd, realized_return_pct, outcome_label, mistake_type, lesson_note)
     VALUES (?, ?, ?, 'TEST', 100, ?, 0.5, ?, ?, ?, ?, ?, ?, 'test')`
  ).run(
    `crypto:${params.symbol}`,
    params.symbol,
    params.action,
    JSON.stringify(params.features),
    params.createdAtIso,
    params.createdAtIso,
    100 * (1 + params.realizedReturnPct / 100),
    params.realizedReturnPct,
    params.outcomeLabel ?? 1,
    params.mistakeType ?? "NONE"
  );
}

describe("Online ML 20/20 — Scientific Anti-Overfitting, Purged OOS & Dual Long/Short", () => {
  it("1. Fixes SHORT HOLD labeling bug: winning SHORT HOLD is scored WIN, losing SHORT HOLD is BAD_SHORT", () => {
    const db = createTestCryptoDb();
    seedAsset(db, "crypto:SOL", "SOL", 95); // Dropped -5% from 100 -> SHORT WIN!
    seedAsset(db, "crypto:NEAR", "NEAR", 104); // Rallied +4% from 100 -> SHORT LOSS!

    const twoHoursAgo = new Date(Date.now() - 120 * 60_000).toISOString();
    const baseFeat: MlFeatureVector = {
      rvol1h: 1.8,
      atr4hPct: 4.0,
      breakout4h: 0,
      breakdown4h: 1,
      aboveEma50_4h: 0,
      aboveVwap15m: 0,
      rsi15m: 30,
      orderbookImbalance: -0.4,
      fundingPct: 0.01,
      fundingKnown: 1,
      dispersionPct: 3.0,
      btc24hPct: -3.5,
    };

    recordMlExperience(db, {
      assetKey: "crypto:SOL",
      symbol: "SOL",
      decisionAction: "HOLD",
      positionDirection: "SHORT",
      brainUsed: "TEST",
      entryPriceUsd: 100,
      features: baseFeat,
      predictedProb: 0.7,
      createdAt: twoHoursAgo,
    });
    recordMlExperience(db, {
      assetKey: "crypto:NEAR",
      symbol: "NEAR",
      decisionAction: "HOLD",
      positionDirection: "SHORT",
      brainUsed: "TEST",
      entryPriceUsd: 100,
      features: baseFeat,
      predictedProb: 0.7,
      createdAt: twoHoursAgo,
    });

    const evaluated = evaluateMaturedMlExperiences(db, 60);
    expect(evaluated).toBe(2);

    const rows = db
      .prepare("SELECT symbol, outcome_label, mistake_type FROM paper_ml_experiences ORDER BY symbol")
      .all() as Array<{ symbol: string; outcome_label: number; mistake_type: string }>;

    const near = rows.find((r) => r.symbol === "NEAR")!;
    const sol = rows.find((r) => r.symbol === "SOL")!;
    expect(sol.outcome_label).toBe(1);
    expect(sol.mistake_type).toBe("NONE");
    expect(near.outcome_label).toBe(0);
    expect(near.mistake_type).toBe("BAD_SHORT");
  });

  it("2. Anti-Overfitting Proof: pure random noise stays strictly in SHADOW mode (never promoted, sizing = 1.0x)", () => {
    const db = createTestCryptoDb();
    const rand = mulberry32(42);
    const startMs = Date.now() - 90 * 2 * 3600_000; // 180h ago, spaced 2h apart

    for (let i = 0; i < 80; i++) {
      const f: MlFeatureVector = {
        rvol1h: rand() * 4,
        atr4hPct: 1 + rand() * 8,
        breakout4h: rand() > 0.5 ? 1 : 0,
        breakdown4h: rand() > 0.5 ? 1 : 0,
        aboveEma50_4h: rand() > 0.5 ? 1 : 0,
        aboveVwap15m: rand() > 0.5 ? 1 : 0,
        rsi15m: rand() * 100,
        orderbookImbalance: rand() * 2 - 1,
        fundingPct: (rand() - 0.5) * 0.1,
        fundingKnown: 1,
        dispersionPct: rand() * 8,
        btc24hPct: (rand() - 0.5) * 10,
        kalmanVelPct: (rand() - 0.5) * 4,
        hurst: 0.2 + rand() * 0.6,
        fearGreed: rand() * 100,
      };
      // Pure independent random returns uncorrelated with features
      const ret = (rand() - 0.5) * 8;
      insertEvaluatedExp(db, {
        symbol: "BTC",
        action: "BUY",
        features: f,
        realizedReturnPct: ret,
        createdAtIso: new Date(startMs + i * 2 * 3600_000).toISOString(),
      });
    }

    const model = trainOnlineMlModel(db);
    expect(model.trainedSamples).toBe(80);
    expect(model.oosMetrics.oosSamples).toBeGreaterThanOrEqual(20);
    // On pure noise, model MUST NOT beat baseline significantly and MUST remain in SHADOW
    expect(model.promotionStatus).toBe("SHADOW");
    expect(model.computeSizingMultiplier({ rvol1h: 2, atr4hPct: 4, breakout4h: 1, aboveEma50_4h: 1, orderbookImbalance: 0.5, fundingPct: 0, dispersionPct: 3, btc24hPct: 2 }, "LONG")).toBe(1.0);
  });

  it("3. Genuine Signal Promotion: learns clean LONG & SHORT regimes, beats Prior OOS (BSS > 0.15), promotes to ACTIVE", () => {
    const db = createTestCryptoDb();
    const rand = mulberry32(1337);
    const startMs = Date.now() - 80 * 2 * 3600_000;

    for (let i = 0; i < 66; i++) {
      const mode = i % 3; // 0 = clean LONG, 1 = clean SHORT, 2 = FLAT
      const jitter = (rand() - 0.5) * 0.2;
      const f: MlFeatureVector =
        mode === 0
          ? {
              rvol1h: 2.5 + jitter,
              atr4hPct: 4.5,
              breakout4h: 1,
              breakdown4h: 0,
              aboveEma50_4h: 1,
              aboveVwap15m: 1,
              rsi15m: 68,
              orderbookImbalance: 0.6,
              fundingPct: 0.005,
              fundingKnown: 1,
              dispersionPct: 5.0,
              btc24hPct: 4.2,
              kalmanVelPct: 1.8,
              hurst: 0.68,
              fearGreed: 65,
            }
          : mode === 1
          ? {
              rvol1h: 2.4 + jitter,
              atr4hPct: 5.0,
              breakout4h: 0,
              breakdown4h: 1,
              aboveEma50_4h: 0,
              aboveVwap15m: 0,
              rsi15m: 25,
              orderbookImbalance: -0.6,
              fundingPct: 0.03,
              fundingKnown: 1,
              dispersionPct: 2.0,
              btc24hPct: -4.8,
              kalmanVelPct: -1.9,
              hurst: 0.66,
              fearGreed: 15,
            }
          : {
              rvol1h: 0.6,
              atr4hPct: 1.5,
              breakout4h: 0,
              breakdown4h: 0,
              aboveEma50_4h: 1,
              aboveVwap15m: 0,
              rsi15m: 50,
              orderbookImbalance: 0.0,
              fundingPct: 0.0,
              fundingKnown: 1,
              dispersionPct: 1.0,
              btc24hPct: 0.1,
              kalmanVelPct: 0.0,
              hurst: 0.42,
              fearGreed: 50,
            };

      const ret = mode === 0 ? 3.8 : mode === 1 ? -4.1 : 0.05;
      insertEvaluatedExp(db, {
        symbol: mode === 0 ? "SOL" : mode === 1 ? "PEPE" : "ETH",
        action: mode === 0 ? "BUY" : mode === 1 ? "SHORT" : "SKIP",
        features: f,
        realizedReturnPct: ret,
        createdAtIso: new Date(startMs + i * 2 * 3600_000).toISOString(),
      });
    }

    const model = trainOnlineMlModel(db);
    expect(model.promotionStatus).toBe("ACTIVE");
    expect(model.oosMetrics.brierSkillScore!).toBeGreaterThan(0.15);
    expect(model.oosMetrics.directionalAccuracyOosPct!).toBeGreaterThanOrEqual(85);

    const bullFeat: MlFeatureVector = {
      rvol1h: 2.6,
      atr4hPct: 4.5,
      breakout4h: 1,
      breakdown4h: 0,
      aboveEma50_4h: 1,
      aboveVwap15m: 1,
      rsi15m: 68,
      orderbookImbalance: 0.6,
      fundingPct: 0.005,
      fundingKnown: 1,
      dispersionPct: 5,
      btc24hPct: 4.5,
      kalmanVelPct: 1.8,
      hurst: 0.68,
      fearGreed: 65,
    };
    const bearFeat: MlFeatureVector = {
      rvol1h: 2.5,
      atr4hPct: 5.0,
      breakout4h: 0,
      breakdown4h: 1,
      aboveEma50_4h: 0,
      aboveVwap15m: 0,
      rsi15m: 22,
      orderbookImbalance: -0.65,
      fundingPct: 0.03,
      fundingKnown: 1,
      dispersionPct: 2,
      btc24hPct: -5.0,
      kalmanVelPct: -2.0,
      hurst: 0.65,
      fearGreed: 12,
    };

    const bullProbs = model.predictProbs(bullFeat);
    const bearProbs = model.predictProbs(bearFeat);
    expect(bullProbs.pLong).toBeGreaterThan(0.65);
    expect(bearProbs.pShort).toBeGreaterThan(0.65);
    // Sizing boost on aligned setup, reduction on contradicted setup
    expect(model.computeSizingMultiplier(bullFeat, "LONG")).toBeGreaterThan(1.0);
    expect(model.computeSizingMultiplier(bearFeat, "LONG")).toBeLessThan(1.0);
  });

  it("4. Purged Walk-Forward Embargo: strictly purges overlapping 60-min boundary samples between train and OOS", () => {
    const db = createTestCryptoDb();
    const baseMs = Date.now() - 40 * 3600_000;
    const f: MlFeatureVector = {
      rvol1h: 1.5,
      atr4hPct: 3.0,
      breakout4h: 1,
      aboveEma50_4h: 1,
      orderbookImbalance: 0.3,
      fundingPct: 0.01,
      dispersionPct: 3.0,
      btc24hPct: 2.0,
    };
    // Insert 20 samples spaced only 15 minutes apart -> boundary samples MUST be purged!
    for (let i = 0; i < 20; i++) {
      insertEvaluatedExp(db, {
        symbol: "BTC",
        action: "BUY",
        features: f,
        realizedReturnPct: i % 2 === 0 ? 2.5 : -2.5,
        createdAtIso: new Date(baseMs + i * 15 * 60_000).toISOString(),
      });
    }
    const model = trainOnlineMlModel(db);
    // With 15-min spacing and 60-min embargo, at least 3 samples at the train/OOS boundary must be purged!
    expect(model.oosMetrics.purgedCount).toBeGreaterThanOrEqual(3);
  });

  it("5. Extreme Outlier & NaN Resilience: probabilities always finite, in [0,1], and sum to 1", () => {
    const db = createTestCryptoDb();
    const model = trainOnlineMlModel(db);
    const toxic: MlFeatureVector = {
      rvol1h: Number.NaN,
      atr4hPct: Number.POSITIVE_INFINITY,
      breakout4h: 1,
      breakdown4h: Number.NEGATIVE_INFINITY,
      aboveEma50_4h: 1,
      orderbookImbalance: 999999,
      fundingPct: -999999,
      dispersionPct: Number.NaN,
      btc24hPct: Number.POSITIVE_INFINITY,
      kalmanVelPct: Number.NaN,
      hurst: -50,
      fearGreed: 5000,
    };
    const p = model.predictProbs(toxic);
    expect(Number.isFinite(p.pLong)).toBe(true);
    expect(Number.isFinite(p.pFlat)).toBe(true);
    expect(Number.isFinite(p.pShort)).toBe(true);
    expect(p.pLong + p.pFlat + p.pShort).toBeCloseTo(1.0, 2);
    expect(computeDirectionalClass(0.1)).toBe(1); // FLAT inside cost hurdle
    expect(computeDirectionalClass(1.0)).toBe(0); // LONG above cost hurdle
    expect(computeDirectionalClass(-1.0)).toBe(2); // SHORT below cost hurdle
  });
});
