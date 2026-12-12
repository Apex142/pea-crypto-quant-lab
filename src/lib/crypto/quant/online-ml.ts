import Database from "better-sqlite3";
import {
  CLASS_LONG,
  CLASS_SHORT,
  FeatureKey,
  ML_FEATURE_KEYS,
  MlFeatureVector,
  MlTriClassProbs,
  OnlineMlModelSummary,
} from "./ml/types";
import {
  computeNormalizedEntropy,
  predictWithParams,
  PRIOR_B,
  PRIOR_W,
  vectorizeFeatures,
} from "./ml/features";
import { calibrateTemperature, fitSoftmaxRidge } from "./ml/softmax-ridge";
import { loadRecentEvaluatedExperiences } from "./ml/experience-repo";
import { computeRegimeBandit } from "./ml/regime-bandit";
import { buildTrainingSamples, evaluatePromotionGate } from "./ml/promotion-gate";

export type {
  BanditArmId,
  BanditArmStats,
  MlFeatureVector,
  MlTriClassProbs,
  OnlineMlModelSummary,
  OnlineMlOosMetrics,
  RegimeBanditSummary,
} from "./ml/types";
export { DIRECTIONAL_HURDLE_PCT, EMBARGO_MS, ML_FEATURE_KEYS } from "./ml/types";
export { computeDirectionalClass, vectorizeFeatures } from "./ml/features";
export { evaluateMaturedMlExperiences, recordMlExperience } from "./ml/experience-repo";

/**
 * Facade (<= 200 lines): trains the 3-class Softmax-Ridge Online ML model with:
 * - Rolling window of the 600 MOST RECENT evaluated experiences
 * - Purged chronological walk-forward split + causal out-of-fold Temperature Scaling
 * - Anti-overfitting Promotion Gate (Brier Skill > +2%, ECE <= 22%, >= 8 distinct cycles)
 * - Discounted UCB1 Regime Bandit for continuous real-time policy adaptation
 */
export function trainOnlineMlModel(db: Database.Database): OnlineMlModelSummary {
  const { totalRecorded, evalRows } = loadRecentEvaluatedExperiences(db, 600);
  const bandit = computeRegimeBandit(evalRows);
  const nowMs = Date.now();
  const samples = buildTrainingSamples(evalRows, nowMs);
  const { oosMetrics, promotionStatus, promotionReason } = evaluatePromotionGate(samples, nowMs);

  const finalFit =
    samples.length >= 8
      ? fitSoftmaxRidge(samples, promotionStatus === "ACTIVE" ? 3.5 : 8.0, 70, 0.08)
      : { W: PRIOR_W, B: PRIOR_B };
  const finalT = samples.length >= 16 ? calibrateTemperature(samples, finalFit.W, finalFit.B) : 1.0;

  const featureWeights: Record<string, number> = {};
  const longWeights: Record<string, number> = {};
  const shortWeights: Record<string, number> = {};
  ML_FEATURE_KEYS.forEach((k: FeatureKey, idx: number) => {
    longWeights[k] = Number(finalFit.W[CLASS_LONG][idx].toFixed(3));
    shortWeights[k] = Number(finalFit.W[CLASS_SHORT][idx].toFixed(3));
    featureWeights[k] = Number((finalFit.W[CLASS_LONG][idx] - finalFit.W[CLASS_SHORT][idx]).toFixed(3));
  });

  const actionEvaluated = evalRows.filter((r) => r.outcome_label !== null);
  const wins = actionEvaluated.filter((r) => r.outcome_label === 1).length;
  const mistakes = [...evalRows].reverse().filter((r) => r.mistake_type && r.mistake_type !== "NONE");

  const predictProbs = (f: MlFeatureVector): MlTriClassProbs => {
    const x = vectorizeFeatures(f);
    if (promotionStatus === "SHADOW") {
      const pPrior = predictWithParams(x, PRIOR_W, PRIOR_B, 1.0);
      const pFit = predictWithParams(x, finalFit.W, finalFit.B, finalT);
      const pLong = Number((0.75 * pPrior.pLong + 0.25 * pFit.pLong).toFixed(4));
      const pFlat = Number((0.75 * pPrior.pFlat + 0.25 * pFit.pFlat).toFixed(4));
      const pShort = Number(Math.max(0, 1 - pLong - pFlat).toFixed(4));
      return {
        pLong,
        pFlat,
        pShort,
        edgeLong: Number((pLong - pShort).toFixed(4)),
        edgeShort: Number((pShort - pLong).toFixed(4)),
        entropy: computeNormalizedEntropy(pLong, pFlat, pShort),
      };
    }
    return predictWithParams(x, finalFit.W, finalFit.B, finalT);
  };

  const predictWinProb = (f: MlFeatureVector, side: "LONG" | "SHORT" = "LONG"): number => {
    const p = predictProbs(f);
    return side === "SHORT" ? p.pShort : p.pLong;
  };

  const computeSizingMultiplier = (f: MlFeatureVector, side: "LONG" | "SHORT"): number => {
    if (promotionStatus !== "ACTIVE") return 1.0;
    const p = predictProbs(f);
    const edge = side === "SHORT" ? p.edgeShort : p.edgeLong;
    const base = edge <= -0.15 ? 0.55 : edge < 0.05 ? 0.85 : edge >= 0.25 ? 1.25 : edge >= 0.12 ? 1.1 : 1.0;
    return Number(Math.max(0.55, Math.min(1.25, base * bandit.sizingTilt)).toFixed(3));
  };

  return {
    modelVersion: "Softmax-Ridge-TempCal-Bandit-v3",
    promotionStatus,
    promotionReason,
    trainedSamples: samples.length,
    totalRecorded,
    liveAccuracyPct:
      oosMetrics.directionalAccuracyOosPct ??
      (actionEvaluated.length > 0 ? Number(((wins / actionEvaluated.length) * 100).toFixed(1)) : null),
    mistakesCount: mistakes.length,
    oosMetrics,
    bandit,
    featureWeights,
    longWeights,
    shortWeights,
    recentMistakes: mistakes.slice(0, 8).map((m) => ({
      id: m.id,
      symbol: m.symbol,
      action: m.decision_action,
      mistakeType: m.mistake_type ?? "NONE",
      returnPct: m.realized_return_pct,
      lesson: m.lesson_note ?? "",
      createdAt: m.created_at,
    })),
    predictProbs,
    predictWinProb,
    computeSizingMultiplier,
  };
}
