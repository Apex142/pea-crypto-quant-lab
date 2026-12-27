import { DIRECTIONAL_HURDLE_PCT, OnlineMlOosMetrics, TrainingSample } from "./types";
import { evaluateOosMetrics } from "./softmax-ridge";
import { evaluateReturnHeadOos, predictExpectedReturnFromHead } from "./return-head";
import { CANDIDATE_RECIPE_VERSION, fitCandidateModel, predictEnsembleProbs } from "./candidate-model";
import { independentLabelBlocks, purgedTemporalSplit, timeBuckets } from "./temporal-split";
import { bootstrapValidationLcb, ValidationBlock } from "./validation-stats";
import { predictWithParams, PRIOR_W, PRIOR_B } from "./features";

/** Evaluate the same tuned/calibrated ensemble recipe later refitted for live use. */
export function evaluatePromotionGate(samples: TrainingSample[], _nowMs = Date.now()) {
  const split = purgedTemporalSplit(samples, 0.7);
  let oosMetrics: OnlineMlOosMetrics = {
    oosSamples: 0, purgedCount: split.purgedCount, brierOos: null, brierPriorOos: null, brierSkillScore: null,
    logLossOos: null, eceOos: null, directionalAccuracyOosPct: null, calibratedTemperature: 1.25,
    returnMaeOosPct: null, returnHitRateOosPct: null, oosIndependentBlocks: 0, brierSkillLcb90: null,
    validatedRecipeVersion: CANDIDATE_RECIPE_VERSION,
  };
  if (split.train.length >= 8 && split.test.length >= 4) {
    const trainAsOf = split.test[0].tsMs;
    const candidate = fitCandidateModel(split.train, trainAsOf);
    const counts = [1, 1, 1];
    for (const s of split.train) counts[s.yClass]++;
    const total = counts.reduce((a, b) => a + b, 0);
    const prior = counts.map((n) => n / total) as [number, number, number];
    const probs = (s: TrainingSample) => predictEnsembleProbs(s.x, candidate.dual, candidate.temperature);
    const metrics = evaluateOosMetrics(split.test, candidate.dual.slow.W, candidate.dual.slow.B, prior, candidate.temperature, probs);
    const returns = evaluateReturnHeadOos(split.test, candidate.returnHead);
    const baselineReturn = split.train.reduce((a, s) => a + s.realizedReturnPct * s.weight, 0) /
      Math.max(1e-8, split.train.reduce((a, s) => a + s.weight, 0));
    const baselineMae = split.test.reduce((a, s) => a + Math.abs(s.realizedReturnPct - baselineReturn), 0) / split.test.length;
    let economicTradeSamples = 0;
    const economicReturn = (s: TrainingSample) => {
      const p = probs(s);
      const side = p.pLong >= p.pShort ? "LONG" : "SHORT";
      const confidence = Math.max(p.pLong, p.pShort);
      const prediction = predictExpectedReturnFromHead(s.x, candidate.returnHead, side);
      if (confidence <= p.pFlat || prediction.expectedNetReturnPct <= 0) return 0;
      if (s.replayNetPct) {
        const net = side === "LONG" ? s.replayNetPct.long : s.replayNetPct.short;
        if (net === null || !Number.isFinite(net)) return 0;
        economicTradeSamples++;
        return net;
      }
      economicTradeSamples++;
      return (side === "SHORT" ? -s.realizedReturnPct : s.realizedReturnPct) - DIRECTIONAL_HURDLE_PCT;
    };
    const blocks = independentLabelBlocks(split.test).map((bucket): ValidationBlock & { mechanicalLoss: number } => {
      let loss = 0, baselineLoss = 0, net = 0, mechanicalLoss = 0;
      for (const s of bucket) {
        const p = probs(s), arr = [p.pLong, p.pFlat, p.pShort];
        const mechanical = predictWithParams(s.x, PRIOR_W, PRIOR_B);
        const mechanicalArr = [mechanical.pLong, mechanical.pFlat, mechanical.pShort];
        for (let c = 0; c < 3; c++) {
          const y = s.yClass === c ? 1 : 0;
          loss += (arr[c] - y) ** 2; baselineLoss += (prior[c] - y) ** 2;
          mechanicalLoss += (mechanicalArr[c] - y) ** 2;
        }
        net += economicReturn(s);
      }
      return { loss, baselineLoss, net, count: bucket.length, mechanicalLoss };
    });
    const lcb = bootstrapValidationLcb(blocks);
    const mechanicalLcb = bootstrapValidationLcb(blocks.map((b) => ({ ...b, baselineLoss: b.mechanicalLoss })));
    const mechanicalTotal = blocks.reduce((a, b) => a + b.mechanicalLoss, 0);
    const mechanicalSkill = mechanicalTotal > 1e-8 ? 1 - blocks.reduce((a, b) => a + b.loss, 0) / mechanicalTotal : 0;
    const netMean = blocks.reduce((a, b) => a + b.net, 0) / Math.max(1, blocks.reduce((a, b) => a + b.count, 0));
    oosMetrics = { ...oosMetrics, ...metrics, purgedCount: split.purgedCount,
      returnMaeOosPct: returns.maePct, returnHitRateOosPct: returns.hitRatePct,
      returnMaeBaselineOosPct: Number(baselineMae.toFixed(3)), oosIndependentBlocks: blocks.length,
      brierSkillLcb90: lcb.skill, opportunityNetReturnOosPct: Number(netMean.toFixed(4)),
      opportunityNetReturnLcb90Pct: lcb.net, economicTradeSamples,
      brierMechanicalPriorOos: mechanicalTotal / Math.max(1, blocks.reduce((a, b) => a + b.count, 0)),
      brierSkillVsMechanical: Number(mechanicalSkill.toFixed(4)), brierMechanicalSkillLcb90: mechanicalLcb.skill,
    };
  }
  const adequate = samples.length >= 48 && timeBuckets(samples).length >= 16 && oosMetrics.oosSamples >= 12 &&
    (oosMetrics.oosIndependentBlocks ?? 0) >= 8;
  const predictive = (oosMetrics.brierSkillScore ?? -1) > 0.02 && (oosMetrics.brierSkillLcb90 ?? -1) > 0 &&
    (oosMetrics.eceOos ?? 1) <= 0.22 && (oosMetrics.brierSkillVsMechanical ?? -1) > 0.02 &&
    (oosMetrics.brierMechanicalSkillLcb90 ?? -1) > 0;
  const usefulReturnHead = oosMetrics.returnMaeOosPct !== null && oosMetrics.returnMaeOosPct !== undefined &&
    oosMetrics.returnMaeOosPct <= (oosMetrics.returnMaeBaselineOosPct ?? 0) &&
    (oosMetrics.returnHitRateOosPct ?? 0) >= 52;
  const economic = (oosMetrics.economicTradeSamples ?? 0) >= 4 && (oosMetrics.opportunityNetReturnLcb90Pct ?? -1) > 0;
  const promotionStatus = adequate && predictive && usefulReturnHead && economic ? "ACTIVE" as const : "SHADOW" as const;
  const promotionReason = promotionStatus === "ACTIVE"
    ? `ML ACTIF : recette ${CANDIDATE_RECIPE_VERSION} validée sur ${oosMetrics.oosIndependentBlocks} blocs non chevauchants ; Brier +${((oosMetrics.brierSkillScore ?? 0) * 100).toFixed(1)}%, LCB90 positif et utilité nette après coûts positive.`
    : `Mode SHADOW : validation ${CANDIDATE_RECIPE_VERSION} insuffisante (${oosMetrics.oosIndependentBlocks ?? 0}/8 blocs non chevauchants ; Brier, incertitude, rendement net et MAE comparés aux références).`;
  return { oosMetrics, promotionStatus, promotionReason };
}
