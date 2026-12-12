import {
  EMBARGO_MS,
  HALF_LIFE_DAYS,
  MlFeatureVector,
  NUM_CLASSES,
  OnlineMlOosMetrics,
  TrainingSample,
} from "./types";
import { EvaluatedExperienceRow } from "./experience-repo";
import { computeDirectionalClass, predictWithParams, vectorizeFeatures } from "./features";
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
      samples.push({
        x: vectorizeFeatures(feat),
        yClass: computeDirectionalClass(r.realized_return_pct),
        realizedReturnPct: Number.isFinite(r.realized_return_pct) ? r.realized_return_pct : 0,
        tsMs: safeTs,
        evaluatedAtMs: safeEvalMs,
        weight: Math.max(0.05, Math.exp((-Math.LN2 * ageDays) / HALF_LIFE_DAYS)),
      });
    } catch { /* skip malformed */ }
  }
  return samples;
}

/**
 * Deterministic Timestamp-Block Bootstrap (100 resamples across independent OOS timestamp blocks)
 * yielding the 90% Lower Confidence Bound (LCB90) of Brier Skill Score — honest uncertainty under cross-crypto correlation!
 */
function computeBlockBootstrapBssLcb90(
  oosBuckets: TrainingSample[][],
  W: [number[], number[], number[]],
  B: [number, number, number],
  priorProbs: [number, number, number],
  temperature: number
): number | null {
  const m = oosBuckets.length;
  if (m < 3) return null;
  const blockScores = oosBuckets.map((bucket) => {
    let bm = 0; let bp = 0;
    for (const s of bucket) {
      const p = predictWithParams(s.x, W, B, temperature);
      const pArr = [p.pLong, p.pFlat, p.pShort];
      for (let c = 0; c < NUM_CLASSES; c++) {
        const y = s.yClass === c ? 1 : 0;
        bm += (pArr[c] - y) ** 2;
        bp += (priorProbs[c] - y) ** 2;
      }
    }
    return { bm, bp };
  });

  // Deterministic LCG PRNG so CI is 100% reproducible across serverless calls
  let state = 133791;
  const nextIdx = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % m;
  };
  const bssDist: number[] = [];
  for (let r = 0; r < 100; r++) {
    let bmSum = 0; let bpSum = 0;
    for (let k = 0; k < m; k++) {
      const pick = blockScores[nextIdx()];
      bmSum += pick.bm;
      bpSum += pick.bp;
    }
    bssDist.push(bpSum > 1e-6 ? 1 - bmSum / bpSum : 0);
  }
  bssDist.sort((a, b) => a - b);
  return Number(bssDist[10].toFixed(4)); // 10th percentile = 90% lower confidence bound
}

/**
 * Timestamp-Grouped Purged Chronological Walk-Forward Evaluation + Anti-Overfitting Promotion Gate.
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
    oosSamples: 0, purgedCount: 0, brierOos: null, brierPriorOos: null, brierSkillScore: null,
    logLossOos: null, eceOos: null, directionalAccuracyOosPct: null, calibratedTemperature: 1.0,
    returnMaeOosPct: null, returnHitRateOosPct: null, oosIndependentBlocks: 0, brierSkillLcb90: null,
  };

  let calibratedT = 1.0;
  if (samples.length >= 16 && orderedBuckets.length >= 4) {
    const splitBucketIdx = Math.max(2, Math.floor(orderedBuckets.length * 0.7));
    const rawTrainSlice = orderedBuckets.slice(0, splitBucketIdx).flat();
    const oosBuckets = orderedBuckets.slice(splitBucketIdx);
    const oosSlice = oosBuckets.flat();
    const oosStartTs = oosSlice[0]?.tsMs ?? nowMs;
    const purgedTrainSlice = rawTrainSlice.filter((s) => Math.max(s.tsMs + EMBARGO_MS, s.evaluatedAtMs) <= oosStartTs);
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
      const brierSkillLcb90 = computeBlockBootstrapBssLcb90(oosBuckets, oosModel.W, oosModel.B, priorProbs, calibratedT);
      oosMetrics = {
        ...evalRes,
        purgedCount,
        returnMaeOosPct: retEval.maePct,
        returnHitRateOosPct: retEval.hitRatePct,
        oosIndependentBlocks: oosBuckets.length,
        brierSkillLcb90,
      };
    } else {
      oosMetrics.purgedCount = purgedCount;
    }
  }

  let promotionStatus: "SHADOW" | "ACTIVE" = "SHADOW";
  let promotionReason = `Mode SHADOW (anti-surapprentissage) : ${samples.length}/24 expériences évaluées (${distinctTimeBuckets}/8 cycles indépendants).`;

  if (samples.length >= 24 && distinctTimeBuckets >= 8 && oosMetrics.oosSamples >= 8 && oosMetrics.brierSkillScore !== null) {
    if (oosMetrics.brierSkillScore > 0.02 && (oosMetrics.eceOos ?? 1) <= 0.22) {
      promotionStatus = "ACTIVE";
      const lcbStr = oosMetrics.brierSkillLcb90 != null ? `, LCB90 ${(oosMetrics.brierSkillLcb90 * 100).toFixed(1)}%` : "";
      promotionReason = `ML PROMU ACTIF : Brier Skill OOS +${(oosMetrics.brierSkillScore * 100).toFixed(1)} %${lcbStr} (ECE ${((oosMetrics.eceOos ?? 0) * 100).toFixed(1)} %, T=${calibratedT.toFixed(2)}, ${oosMetrics.oosSamples} pts / ${oosMetrics.oosIndependentBlocks ?? 0} blocs).`;
    } else {
      promotionStatus = "SHADOW";
      promotionReason = `Mode SHADOW (garde anti-surapprentissage) : Brier Skill OOS ${(oosMetrics.brierSkillScore * 100).toFixed(1)} % (seuil > +2 %) ou ECE trop élevée — priors conservés.`;
    }
  }

  return { oosMetrics, promotionStatus, promotionReason };
}
