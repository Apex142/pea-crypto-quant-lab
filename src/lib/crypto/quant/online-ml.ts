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
  predictWithParams,
  PRIOR_B,
  PRIOR_W,
  vectorizeFeatures,
} from "./ml/features";
import { loadRecentEvaluatedExperiences } from "./ml/experience-repo";
import { loadReplayedExperiences } from "./ml/opportunity-replay";
import { computeRegimeBandit } from "./ml/regime-bandit";
import { buildTrainingSamples, evaluatePromotionGate } from "./ml/promotion-gate";
import { predictExpectedReturnFromHead } from "./ml/return-head";
import { fitCandidateModel, predictEnsembleProbs } from "./ml/candidate-model";
import { computeScientificKellySizing } from "./ml/position-sizer";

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
export function trainOnlineMlModel(db: Database.Database, options: { replayedOnly?: boolean } = {}): OnlineMlModelSummary {
  const nowMs = Date.now();
  const replay = options.replayedOnly ? loadReplayedExperiences(db, nowMs) : undefined;
  const { totalRecorded, evalRows } = replay ?? loadRecentEvaluatedExperiences(db, 1200);
  const candidateBandit = computeRegimeBandit(evalRows);
  const samples = buildTrainingSamples(evalRows, nowMs);
  const { oosMetrics, promotionStatus, promotionReason } = evaluatePromotionGate(samples, nowMs);
  const candidate = fitCandidateModel(samples, nowMs);
  const { dual, metaParams, returnHead } = candidate;
  const finalT = candidate.temperature;
  // Classifier promotion does not validate the separate bandit trading policy.
  // Keep the latter observational until a policy replay proves its own value.
  const bandit = {
    recommendedArm: "DEFENSIVE_CASH" as const, sizingTilt: 1, arms: [],
    rationale: "Bandit observé uniquement : aucune politique Bandit validée sur les exécutions réelles simulées.",
  };
  const liveDrift = promotionStatus === "ACTIVE" ? dual.drift : {
    ...dual.drift, status: "STABLE" as const, riskDampener: 1,
    detail: "ML SHADOW : dérive observée uniquement, aucune modification du risque mécanique.",
  };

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
  const mistakes = replay?.mistakes ?? [...evalRows].reverse().filter((r) => r.mistake_type && r.mistake_type !== "NONE");
  const seenMistakes = new Set<string>();
  const recentMistakes = mistakes.filter((m) => {
    const key = `${m.symbol}:${m.mistake_type}:${m.created_at.slice(0, 13)}`;
    if (seenMistakes.has(key)) return false;
    seenMistakes.add(key);
    return true;
  });

  const predictProbs = (f: MlFeatureVector): MlTriClassProbs => {
    const x = vectorizeFeatures(f);
    return promotionStatus === "SHADOW" ? predictWithParams(x, PRIOR_W, PRIOR_B, 1)
      : predictEnsembleProbs(x, dual, finalT);
  };

  const predictWinProb = (f: MlFeatureVector, side: "LONG" | "SHORT" = "LONG"): number => {
    const p = predictProbs(f);
    return side === "SHORT" ? p.pShort : p.pLong;
  };

  const predictExpectedReturn = (f: MlFeatureVector, side: "LONG" | "SHORT" = "LONG"): ExpectedReturnPrediction =>
    promotionStatus === "ACTIVE" ? predictExpectedReturnFromHead(vectorizeFeatures(f), returnHead, side)
      : { expectedRawReturnPct: 0, expectedNetReturnPct: 0, lowerBoundNetPct: 0, residualVolPct: 2.8, positiveExpectancy: false };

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
      drift: liveDrift,
    });

  return {
    modelVersion: candidate.recipeVersion,
    promotionStatus,
    promotionReason,
    trainedSamples: samples.length,
    replayProgress: replay ? { replayed: replay.replayed, pending: replay.pending, expired: totalRecorded - replay.replayed - replay.pending } : undefined,
    totalRecorded,
    liveAccuracyPct:
      oosMetrics.directionalAccuracyOosPct ??
      (actionEvaluated.length > 0 ? Number(((wins / actionEvaluated.length) * 100).toFixed(1)) : null),
    mistakesCount: recentMistakes.length,
    oosMetrics,
    bandit,
    ensemble: dual.summary,
    drift: liveDrift,
    candidateDiagnostics: { bandit: candidateBandit, drift: dual.drift, temperature: finalT },
    metaParams,
    featureWeights,
    longWeights,
    shortWeights,
    recentMistakes: recentMistakes.slice(0, 8).map((m) => ({
      id: m.id,
      symbol: m.symbol,
      action: m.decision_action,
      mistakeType: m.mistake_type ?? "NONE",
      returnPct: replay ? JSON.parse(m.features_json)._replayResult.lessonNetPct ?? m.realized_return_pct : m.realized_return_pct,
      lesson: m.lesson_note ?? "",
      createdAt: m.created_at,
    })),
    predictProbs,
    predictCandidateProbs: (f) => predictEnsembleProbs(vectorizeFeatures(f), dual, finalT),
    predictCandidateExpectedReturn: (f, side = "LONG") => predictExpectedReturnFromHead(vectorizeFeatures(f), returnHead, side),
    predictWinProb,
    predictExpectedReturn,
    computeSizingMultiplier,
    computeKellySizing,
  };
}
