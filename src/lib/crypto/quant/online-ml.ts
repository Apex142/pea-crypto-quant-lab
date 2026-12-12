import Database from "better-sqlite3";
import {
  CLASS_LONG,
  CLASS_SHORT,
  ExpectedReturnPrediction,
  FeatureKey,
  KellySizingInput,
  KellySizingResult,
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
import { calibrateTemperature } from "./ml/softmax-ridge";
import { loadRecentEvaluatedExperiences } from "./ml/experience-repo";
import { computeRegimeBandit } from "./ml/regime-bandit";
import { buildTrainingSamples, evaluatePromotionGate } from "./ml/promotion-gate";
import { fitHuberReturnHead, predictExpectedReturnFromHead } from "./ml/return-head";
import { fitHedgeEnsembleAndDrift } from "./ml/hedge-drift";
import { computeScientificKellySizing } from "./ml/position-sizer";
import { autoTuneHyperparams } from "./ml/meta-tuner";

export type {
  BanditArmId,
  BanditArmStats,
  DriftMonitorSummary,
  ExpectedReturnPrediction,
  HedgeEnsembleSummary,
  KellySizingInput,
  KellySizingResult,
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
 * Facade (<= 200 lines): Dual-Head Self-Tuning Hedge-Ensemble Online ML v5:
 * - Inner-fold Purged Auto-Hyperparameter Meta-Tuner (L2 + Fast Half-Life)
 * - Softmax-Ridge Dual-Speed Hedge Ensemble (Slow 14d + Fast tuned) + Page-Hinkley Regime Drift
 * - Huber-Ridge Expected Return Head E[r] net of costs + Block Standard Error
 * - Timestamp-Grouped Purged Walk-Forward Split + Out-of-Fold Temperature Scaling
 * - Sortino-Penalized Economic Utility Bandit (with Shadow Counterfactual Learning) + Quarter-Kelly Sizer
 */
export function trainOnlineMlModel(db: Database.Database): OnlineMlModelSummary {
  const { totalRecorded, evalRows } = loadRecentEvaluatedExperiences(db, 1200);
  const bandit = computeRegimeBandit(evalRows);
  const nowMs = Date.now();
  const samples = buildTrainingSamples(evalRows, nowMs);
  const { oosMetrics, promotionStatus, promotionReason } = evaluatePromotionGate(samples, nowMs);
  const metaParams = autoTuneHyperparams(samples, promotionStatus, nowMs);

  const dual =
    samples.length >= 8
      ? fitHedgeEnsembleAndDrift(samples, metaParams.l2Slow, metaParams.l2Fast, nowMs, metaParams.fastHalfLifeDays)
      : {
          slow: { W: PRIOR_W, B: PRIOR_B },
          fast: { W: PRIOR_W, B: PRIOR_B },
          summary: { slowWeight: 0.65, fastWeight: 0.35, timestampBucketsEvaluated: 0 },
          drift: {
            status: "STABLE" as const,
            pageHinkleyStat: 0,
            threshold: 0.45,
            riskDampener: 1.0,
            detail: "Priors bayésiens actifs (échantillon initial < 8).",
          },
        };

  const finalT = samples.length >= 16 ? calibrateTemperature(samples) : 1.0;
  const returnHead = fitHuberReturnHead(samples, promotionStatus === "ACTIVE" ? 5.5 : 9.0, 65, 0.05);

  const { slowWeight, fastWeight } = dual.summary;
  const featureWeights: Record<string, number> = {};
  const longWeights: Record<string, number> = {};
  const shortWeights: Record<string, number> = {};
  ML_FEATURE_KEYS.forEach((k: FeatureKey, idx: number) => {
    const wLong = slowWeight * dual.slow.W[CLASS_LONG][idx] + fastWeight * dual.fast.W[CLASS_LONG][idx];
    const wShort = slowWeight * dual.slow.W[CLASS_SHORT][idx] + fastWeight * dual.fast.W[CLASS_SHORT][idx];
    longWeights[k] = Number(wLong.toFixed(3));
    shortWeights[k] = Number(wShort.toFixed(3));
    featureWeights[k] = Number((wLong - wShort).toFixed(3));
  });

  const actionEvaluated = evalRows.filter((r) => r.outcome_label !== null);
  const wins = actionEvaluated.filter((r) => r.outcome_label === 1).length;
  const mistakes = [...evalRows].reverse().filter((r) => r.mistake_type && r.mistake_type !== "NONE");

  const predictProbs = (f: MlFeatureVector): MlTriClassProbs => {
    const x = vectorizeFeatures(f);
    const pSlow = predictWithParams(x, dual.slow.W, dual.slow.B, finalT);
    const pFast = predictWithParams(x, dual.fast.W, dual.fast.B, finalT);
    const rawLong = slowWeight * pSlow.pLong + fastWeight * pFast.pLong;
    const rawFlat = slowWeight * pSlow.pFlat + fastWeight * pFast.pFlat;
    const rawShort = Math.max(0, 1 - rawLong - rawFlat);

    if (promotionStatus === "SHADOW") {
      const pPrior = predictWithParams(x, PRIOR_W, PRIOR_B, 1.0);
      const pLong = Number((0.75 * pPrior.pLong + 0.25 * rawLong).toFixed(4));
      const pFlat = Number((0.75 * pPrior.pFlat + 0.25 * rawFlat).toFixed(4));
      const pShort = Number(Math.max(0, 1 - pLong - pFlat).toFixed(4));
      return {
        pLong, pFlat, pShort,
        edgeLong: Number((pLong - pShort).toFixed(4)),
        edgeShort: Number((pShort - pLong).toFixed(4)),
        entropy: computeNormalizedEntropy(pLong, pFlat, pShort),
      };
    }
    const pLong = Number(rawLong.toFixed(4));
    const pFlat = Number(rawFlat.toFixed(4));
    const pShort = Number(rawShort.toFixed(4));
    return {
      pLong, pFlat, pShort,
      edgeLong: Number((pLong - pShort).toFixed(4)),
      edgeShort: Number((pShort - pLong).toFixed(4)),
      entropy: computeNormalizedEntropy(pLong, pFlat, pShort),
    };
  };

  const predictWinProb = (f: MlFeatureVector, side: "LONG" | "SHORT" = "LONG"): number => {
    const p = predictProbs(f);
    return side === "SHORT" ? p.pShort : p.pLong;
  };

  const predictExpectedReturn = (f: MlFeatureVector, side: "LONG" | "SHORT" = "LONG"): ExpectedReturnPrediction =>
    predictExpectedReturnFromHead(vectorizeFeatures(f), returnHead, side);

  const computeSizingMultiplier = (f: MlFeatureVector, side: "LONG" | "SHORT"): number => {
    if (promotionStatus !== "ACTIVE") return 1.0;
    const p = predictProbs(f);
    const edge = side === "SHORT" ? p.edgeShort : p.edgeLong;
    const base = edge <= -0.15 ? 0.55 : edge < 0.05 ? 0.85 : edge >= 0.25 ? 1.25 : edge >= 0.12 ? 1.1 : 1.0;
    return Number(Math.max(0.5, Math.min(1.25, base * bandit.sizingTilt * dual.drift.riskDampener)).toFixed(3));
  };

  const computeKellySizing = (input: KellySizingInput): KellySizingResult =>
    computeScientificKellySizing({
      input,
      promotionStatus,
      probs: predictProbs(input.features),
      expRet: predictExpectedReturn(input.features, input.side),
      bandit,
      drift: dual.drift,
    });

  return {
    modelVersion: "DualHead-MetaTuned-Hedge-Kelly-v5",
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
    ensemble: dual.summary,
    drift: dual.drift,
    metaParams,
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
    predictExpectedReturn,
    computeSizingMultiplier,
    computeKellySizing,
  };
}
