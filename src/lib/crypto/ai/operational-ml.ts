import { MlFeatureVector, OnlineMlModelSummary } from "../quant/online-ml";
import { KellySizingInput } from "../quant/ml/types";
import { computeScientificKellySizing } from "../quant/ml/position-sizer";
import { predictWithParams, PRIOR_B, PRIOR_W, vectorizeFeatures } from "../quant/ml/features";

/** Runtime boundary: an observational candidate cannot veto or resize a live trade. */
export function operationalPrediction(model: OnlineMlModelSummary, features: MlFeatureVector, side: "LONG" | "SHORT") {
  return {
    probs: model.promotionStatus === "ACTIVE" ? model.predictProbs(features)
      : predictWithParams(vectorizeFeatures(features), PRIOR_W, PRIOR_B),
    expRet: model.promotionStatus === "ACTIVE" ? model.predictExpectedReturn(features, side)
      : { expectedRawReturnPct: 0, expectedNetReturnPct: 0, lowerBoundNetPct: 0, residualVolPct: 2.8, positiveExpectancy: false },
  };
}

export function operationalSizing(model: OnlineMlModelSummary, input: KellySizingInput) {
  if (model.promotionStatus === "ACTIVE") return model.computeKellySizing(input);
  const { probs, expRet } = operationalPrediction(model, input.features, input.side);
  return computeScientificKellySizing({ input, promotionStatus: "SHADOW", probs, expRet,
    bandit: { recommendedArm: "DEFENSIVE_CASH", sizingTilt: 1, arms: [], rationale: "Observation uniquement." },
    drift: { status: "STABLE", riskDampener: 1, pageHinkleyStat: 0, threshold: 0.45, detail: "Observation uniquement." } });
}
