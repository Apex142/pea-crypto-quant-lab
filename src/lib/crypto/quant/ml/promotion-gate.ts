import {
  EMBARGO_MS,
  HALF_LIFE_DAYS,
  MlFeatureVector,
  OnlineMlOosMetrics,
  TrainingSample,
} from "./types";
import { EvaluatedExperienceRow } from "./experience-repo";
import { computeDirectionalClass, vectorizeFeatures } from "./features";
import { calibrateTemperature, evaluateOosMetrics, fitSoftmaxRidge } from "./softmax-ridge";

export function buildTrainingSamples(evalRows: EvaluatedExperienceRow[], nowMs = Date.now()): TrainingSample[] {
  const samples: TrainingSample[] = [];
  for (const r of evalRows) {
    try {
      const feat = JSON.parse(r.features_json) as MlFeatureVector;
      const tsMs = new Date(r.created_at).getTime();
      const safeTs = Number.isFinite(tsMs) ? tsMs : nowMs;
      const evalMsRaw = r.evaluated_at ? new Date(r.evaluated_at).getTime() : safeTs;
      const safeEvalMs = Number.isFinite(evalMsRaw) ? evalMsRaw : safeTs;
      const ageDays = Math.max(0, (nowMs - safeTs) / (24 * 3600 * 1000));
      const decayWeight = Math.exp((-Math.LN2 * ageDays) / HALF_LIFE_DAYS);
      samples.push({
        x: vectorizeFeatures(feat),
        yClass: computeDirectionalClass(r.realized_return_pct),
        tsMs: safeTs,
        evaluatedAtMs: safeEvalMs,
        weight: Math.max(0.05, decayWeight),
      });
    } catch {
      // skip malformed rows
    }
  }
  return samples;
}

/**
 * Purged Chronological Walk-Forward Evaluation + Anti-Overfitting Promotion Gate.
 */
export function evaluatePromotionGate(
  samples: TrainingSample[],
  nowMs = Date.now()
): {
  oosMetrics: OnlineMlOosMetrics;
  promotionStatus: "SHADOW" | "ACTIVE";
  promotionReason: string;
} {
  const distinctTimeBuckets = new Set(samples.map((s) => Math.floor(s.tsMs / (5 * 60_000)))).size;
  let oosMetrics: OnlineMlOosMetrics = {
    oosSamples: 0,
    purgedCount: 0,
    brierOos: null,
    brierPriorOos: null,
    brierSkillScore: null,
    logLossOos: null,
    eceOos: null,
    directionalAccuracyOosPct: null,
    calibratedTemperature: 1.0,
  };

  let calibratedT = 1.0;
  if (samples.length >= 16) {
    const splitIdx = Math.floor(samples.length * 0.7);
    const oosSlice = samples.slice(splitIdx);
    const oosStartTs = oosSlice[0]?.tsMs ?? nowMs;
    const rawTrainSlice = samples.slice(0, splitIdx);
    const purgedTrainSlice = rawTrainSlice.filter(
      (s) => Math.max(s.tsMs + EMBARGO_MS, s.evaluatedAtMs) <= oosStartTs
    );
    const purgedCount = rawTrainSlice.length - purgedTrainSlice.length;

    const counts = [1, 1, 1];
    for (const s of purgedTrainSlice) counts[s.yClass]++;
    const tot = counts[0] + counts[1] + counts[2];
    const priorProbs: [number, number, number] = [counts[0] / tot, counts[1] / tot, counts[2] / tot];

    if (purgedTrainSlice.length >= 8 && oosSlice.length >= 4) {
      const oosModel = fitSoftmaxRidge(purgedTrainSlice, 4.0, 70, 0.08);
      calibratedT = calibrateTemperature(purgedTrainSlice, oosModel.W, oosModel.B);
      const evalRes = evaluateOosMetrics(oosSlice, oosModel.W, oosModel.B, priorProbs, calibratedT);
      oosMetrics = { ...evalRes, purgedCount };
    } else {
      oosMetrics.purgedCount = purgedCount;
    }
  }

  const minTrain = 24;
  const minOos = 8;
  const minDistinctCycles = 8;
  const minSkill = 0.02;
  const maxEce = 0.22;

  let promotionStatus: "SHADOW" | "ACTIVE" = "SHADOW";
  let promotionReason = `Mode SHADOW (anti-surapprentissage) : ${samples.length}/${minTrain} expériences évaluées (${distinctTimeBuckets}/${minDistinctCycles} cycles indépendants).`;

  if (
    samples.length >= minTrain &&
    distinctTimeBuckets >= minDistinctCycles &&
    oosMetrics.oosSamples >= minOos &&
    oosMetrics.brierSkillScore !== null
  ) {
    if (oosMetrics.brierSkillScore > minSkill && (oosMetrics.eceOos ?? 1) <= maxEce) {
      promotionStatus = "ACTIVE";
      promotionReason = `ML PROMU ACTIF : Brier Skill OOS +${(oosMetrics.brierSkillScore * 100).toFixed(1)} % vs baseline (ECE ${((oosMetrics.eceOos ?? 0) * 100).toFixed(1)} %, T=${calibratedT.toFixed(2)}, ${oosMetrics.oosSamples} pts OOS purgés).`;
    } else {
      promotionStatus = "SHADOW";
      promotionReason = `Mode SHADOW (garde anti-surapprentissage) : Brier Skill OOS ${(oosMetrics.brierSkillScore * 100).toFixed(1)} % (seuil > +2 %) ou ECE trop élevée — priors conservés.`;
    }
  }

  return { oosMetrics, promotionStatus, promotionReason };
}
