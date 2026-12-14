import { afterEach, describe, expect, it, vi } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { trainOnlineMlModel } from "../src/lib/crypto/quant/online-ml";
import { computeScientificKellySizing } from "../src/lib/crypto/quant/ml/position-sizer";
import { fitCandidateModel, predictEnsembleProbs } from "../src/lib/crypto/quant/ml/candidate-model";
import { evaluateOosMetrics } from "../src/lib/crypto/quant/ml/softmax-ridge";
import { evaluatePromotionGate } from "../src/lib/crypto/quant/ml/promotion-gate";
import { independentLabelBlocks, purgedTemporalSplit } from "../src/lib/crypto/quant/ml/temporal-split";
import { recordMlExperience, evaluateMaturedMlExperiences } from "../src/lib/crypto/quant/ml/experience-repo";
import { buildTrainingSamples } from "../src/lib/crypto/quant/ml/promotion-gate";
import { bootstrapValidationLcb } from "../src/lib/crypto/quant/ml/validation-stats";
import { MlFeatureVector, TrainingSample } from "../src/lib/crypto/quant/ml/types";
import { vectorizeFeatures } from "../src/lib/crypto/quant/ml/features";

const feature: MlFeatureVector = { rvol1h: 2, atr4hPct: 3, breakout4h: 1, aboveEma50_4h: 1,
  orderbookImbalance: 0.4, fundingPct: 0, dispersionPct: 3, btc24hPct: 2 };
const sizingBase: Parameters<typeof computeScientificKellySizing>[0] = {
  input: { features: feature, side: "LONG", equityUsd: 100, cashUsd: 100, currentGrossExposureUsd: 0,
    requestedAllocPct: 20, stopDistanceFrac: 0.04 }, promotionStatus: "ACTIVE",
  probs: { pLong: 0.75, pFlat: 0.15, pShort: 0.1, edgeLong: 0.65, edgeShort: -0.65, entropy: 0.5 },
  expRet: { expectedRawReturnPct: 2, expectedNetReturnPct: 1.65, lowerBoundNetPct: 1,
    residualVolPct: 3, positiveExpectancy: true },
  bandit: { recommendedArm: "MOMENTUM_LONG", sizingTilt: 1.15, arms: [], rationale: "" },
  drift: { status: "STABLE", pageHinkleyStat: 0, threshold: 0.45, riskDampener: 1, detail: "" },
};
function makeSamples(n = 72): TrainingSample[] {
  const base = Date.parse("2026-10-01T00:00:00Z");
  return Array.from({ length: n }, (_, i) => {
    const sign = i % 3 === 0 ? 1 : i % 3 === 1 ? -1 : 0;
    return { x: vectorizeFeatures({ ...feature, breakout4h: sign > 0 ? 1 : 0,
      breakdown4h: sign < 0 ? 1 : 0, aboveEma50_4h: sign >= 0 ? 1 : 0,
      orderbookImbalance: sign * 0.7, btc24hPct: sign * 4 }),
      yClass: sign > 0 ? 0 : sign < 0 ? 2 : 1, realizedReturnPct: sign * 4,
      tsMs: base + i * 2 * 3600_000, evaluatedAtMs: base + (i * 2 + 1) * 3600_000, weight: 1 };
  });
}
afterEach(() => vi.useRealTimers());

describe("ML policy regression protection", () => {
  it("admits small positions without rounding up to the simulation minimum", () => {
    for (const requestedAllocPct of [0, 1, 4.999, 5, 6.90, 8.31, 10, 12, 20]) {
      const result = computeScientificKellySizing({ ...sizingBase,
        input: { ...sizingBase.input, requestedAllocPct } });
      expect(result.notionalUsd).toBeLessThanOrEqual(requestedAllocPct);
      expect(result.notionalUsd).toBe(requestedAllocPct < 5 ? 0 : requestedAllocPct);
    }
  });

  it("uses a real Kelly cap in ACTIVE, including uncertainty and zero/negative edge", () => {
    for (const expectedNetReturnPct of [0, -0.1, 0.01]) {
      const result = computeScientificKellySizing({ ...sizingBase,
        expRet: { ...sizingBase.expRet, expectedNetReturnPct, lowerBoundNetPct: -0.2 } });
      expect(result.notionalUsd).toBe(0);
    }
    const malformed = computeScientificKellySizing({ ...sizingBase,
      input: { ...sizingBase.input, stopDistanceFrac: NaN } });
    expect(malformed.notionalUsd).toBe(0);
  });

  it("SHADOW keeps deterministic size independent of learned edge, bandit and drift", () => {
    const result = computeScientificKellySizing({ ...sizingBase, promotionStatus: "SHADOW",
      expRet: { ...sizingBase.expRet, expectedNetReturnPct: -6, lowerBoundNetPct: -8 },
      bandit: { ...sizingBase.bandit, sizingTilt: 0.01 },
      drift: { ...sizingBase.drift, status: "DRIFT_ALERT", riskDampener: 0.01 } });
    expect(result.notionalUsd).toBe(20);
    expect(result.sizingMultiplier).toBe(1);
  });

  it("SHADOW learning cannot change public probabilities or live return estimates", () => {
    const empty = openCryptoDatabase(":memory:"), populated = openCryptoDatabase(":memory:");
    for (let i = 0; i < 10; i++) {
      populated.prepare(`INSERT INTO paper_ml_experiences
        (asset_key,symbol,decision_action,brain_used,entry_price_usd,features_json,predicted_prob,
         created_at,evaluated_at,realized_return_pct) VALUES ('BTC','BTC','BUY','TEST',100,?,0.5,?,?,?)`)
        .run(JSON.stringify(feature), "2026-10-01T00:00:00Z", "2026-10-01T01:00:00Z", -5);
    }
    const a = trainOnlineMlModel(empty), b = trainOnlineMlModel(populated);
    expect(b.promotionStatus).toBe("SHADOW");
    expect(b.predictProbs(feature)).toEqual(a.predictProbs(feature));
    expect(b.predictExpectedReturn(feature)).toEqual(a.predictExpectedReturn(feature));
    expect(b.bandit?.arms).toEqual([]);
    expect(b.candidateDiagnostics?.bandit.arms.length).toBeGreaterThan(0);
    empty.close(); populated.close();
  });

  it("scores the same calibrated/tuned ensemble recipe that is used for deployment", () => {
    const samples = makeSamples();
    const split = purgedTemporalSplit(samples, 0.7);
    const model = fitCandidateModel(split.train, split.test[0].tsMs);
    const counts = [1, 1, 1]; for (const s of split.train) counts[s.yClass]++;
    const prior = counts.map((n) => n / counts.reduce((a, b) => a + b, 0)) as [number, number, number];
    const expected = evaluateOosMetrics(split.test, model.dual.slow.W, model.dual.slow.B, prior,
      model.temperature, (s) => predictEnsembleProbs(s.x, model.dual, model.temperature));
    const actual = evaluatePromotionGate(samples);
    expect(actual.oosMetrics.brierOos).toBe(expected.brierOos);
    expect(actual.oosMetrics.calibratedTemperature).toBe(expected.calibratedTemperature);
    expect(actual.oosMetrics.validatedRecipeVersion).toBe(model.recipeVersion);
    expect(actual.promotionStatus).toBe("ACTIVE");
    expect(actual.oosMetrics.opportunityNetReturnLcb90Pct).toBeGreaterThan(0);
  });

  it("does not count dense overlapping hourly labels as independent evidence", () => {
    const samples = makeSamples(72).map((s, i) => ({ ...s, tsMs: i * 5 * 60_000,
      evaluatedAtMs: i * 5 * 60_000 + 3600_000 }));
    const blocks = independentLabelBlocks(samples);
    expect(blocks.length).toBeLessThan(8);
    expect(evaluatePromotionGate(samples).promotionStatus).toBe("SHADOW");
    for (let i = 1; i < blocks.length; i++) {
      expect(blocks[i][0].tsMs).toBeGreaterThan(Math.max(...blocks[i - 1].map((s) => s.evaluatedAtMs)));
    }
  });

  it("purges cross-asset calibration boundaries and handles variable label arrival times", () => {
    const rows = makeSamples(30).flatMap((s) => [s, { ...s, x: [...s.x] }]);
    rows[38].evaluatedAtMs = rows.at(-1)!.tsMs + 3600_000;
    const split = purgedTemporalSplit(rows, 0.7);
    expect(split.train.every((s) => Math.max(s.tsMs + 3600_000, s.evaluatedAtMs) < split.test[0].tsMs)).toBe(true);
    expect(split.purgedCount).toBeGreaterThan(0);
  });

  it("preserves late/stale labels as observations but excludes them from model training", () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date("2026-12-14T12:00:00Z"));
    const db = openCryptoDatabase(":memory:");
    db.prepare("UPDATE crypto_assets SET last_price_usd=100,updated_at='2026-12-14T10:00:00Z' WHERE symbol='BTC'").run();
    const asset = db.prepare("SELECT asset_key FROM crypto_assets WHERE symbol='BTC'").get() as { asset_key: string };
    recordMlExperience(db, { assetKey: asset.asset_key, symbol: "BTC", decisionAction: "BUY", brainUsed: "TEST",
      entryPriceUsd: 100, features: feature, predictedProb: 0.5, createdAt: "2026-12-14T10:00:00Z" });
    expect(evaluateMaturedMlExperiences(db)).toBe(1);
    const rows = db.prepare("SELECT * FROM paper_ml_experiences").all() as never[];
    expect(rows.length).toBe(1);
    expect(buildTrainingSamples(rows).length).toBe(0);
    db.close();
  });

  it("bootstrap uses varying block samples and penalizes an unstable apparent edge", () => {
    const result = bootstrapValidationLcb(Array.from({ length: 16 }, (_, i) => ({
      loss: i === 0 ? 10 : 0.2, baselineLoss: 1, net: i === 0 ? -30 : 1, count: 1 })));
    expect(result.skill).toBeLessThan(0);
    expect(result.net).toBeLessThan(0);
  });
});
