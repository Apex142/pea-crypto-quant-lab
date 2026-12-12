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
import { evaluateReturnHeadOos, fitHuberReturnHead } from "./return-head";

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
        realizedReturnPct: Number.isFinite(r.realized_return_pct) ? r.realized_return_pct : 0,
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
 * Timestamp-Grouped Purged Chronological Walk-Forward Evaluation + Anti-Overfitting Promotion Gate.
 * Guarantees all cryptos from the same 5-min decision timestamp stay in the SAME fold (zero cross-sectional leakage!).
 */
export function evaluatePromotionGate(
  samples: TrainingSample[],
  nowMs = Date.now()
): {
  oosMetrics: OnlineMlOosMetrics;
  promotionStatus: "SHADOW" | "ACTIVE";
  promotionReason: string;
} {
  const bucketMap = new Map<number, TrainingSample[]>();
  for (const s of samples) {
    const b = Math.floor(s.tsMs / (5 * 60_000));
    const arr = bucketMap.get(b) ?? [];
    arr.push(s);
    bucketMap.set(b, arr);
  }
  const orderedBuckets = Array.from(bucketMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map((x) => x[1]);
  const distinctTimeBuckets = orderedBuckets.length;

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
    returnMaeOosPct: null,
    returnHitRateOosPct: null,
  };

  let calibratedT = 1.0;
  if (samples.length >= 16 && orderedBuckets.length >= 4) {
    const splitBucketIdx = Math.max(2, Math.floor(orderedBuckets.length * 0.7));
    const rawTrainSlice = orderedBuckets.slice(0, splitBucketIdx).flat();
    const oosSlice = orderedBuckets.slice(splitBucketIdx).flat();
    const oosStartTs = oosSlice[0]?.tsMs ?? nowMs;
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
      const retHeadOos = fitHuberReturnHead(purgedTrainSlice, 6.0, 60, 0.05);
      const retEval = evaluateReturnHeadOos(oosSlice, retHeadOos);
      oosMetrics = {
        ...evalRes,
        purgedCount,
        returnMaeOosPct: retEval.maePct,
        returnHitRateOosPct: retEval.hitRatePct,
      };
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
      const retNote =
        oosMetrics.returnMaeOosPct !== null && oosMetrics.returnMaeOosPct !== undefined
          ? `, MAE E[r] ${oosMetrics.returnMaeOosPct.toFixed(2)}%`
          : "";
      promotionReason = `ML PROMU ACTIF : Brier Skill OOS +${(oosMetrics.brierSkillScore * 100).toFixed(1)} % (ECE ${((oosMetrics.eceOos ?? 0) * 100).toFixed(1)} %, T=${calibratedT.toFixed(2)}${retNote}, ${oosMetrics.oosSamples} pts OOS purgés).`;
    } else {
      promotionStatus = "SHADOW";
      promotionReason = `Mode SHADOW (garde anti-surapprentissage) : Brier Skill OOS ${(oosMetrics.brierSkillScore * 100).toFixed(1)} % (seuil > +2 %) ou ECE trop élevée — priors conservés.`;
    }
  }

  return { oosMetrics, promotionStatus, promotionReason };
}
