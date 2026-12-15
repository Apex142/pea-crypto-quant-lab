import {
  HALF_LIFE_DAYS,
  MlFeatureVector,
  TrainingSample,
} from "./types";
import { EvaluatedExperienceRow } from "./experience-repo";
import { computeDirectionalClass, vectorizeFeatures } from "./features";

export function buildTrainingSamples(evalRows: EvaluatedExperienceRow[], nowMs = Date.now()): TrainingSample[] {
  const samples: TrainingSample[] = [];
  for (const r of evalRows) {
    try {
      const feat = JSON.parse(r.features_json) as MlFeatureVector & {
        _labelEligible?: boolean; _replayResult?: { long: number | null; short: number | null };
      };
      if (feat._labelEligible === false || !Number.isFinite(r.realized_return_pct)) continue;
      const tsMs = new Date(r.created_at).getTime();
      const safeTs = Number.isFinite(tsMs) ? tsMs : nowMs;
      const evalMsRaw = r.evaluated_at ? new Date(r.evaluated_at).getTime() : safeTs;
      const safeEvalMs = Number.isFinite(evalMsRaw) ? evalMsRaw : safeTs;
      if (!Number.isFinite(tsMs) || !Number.isFinite(evalMsRaw) || safeTs > nowMs || safeEvalMs > nowMs) continue;
      const ageDays = Math.max(0, (nowMs - safeTs) / (24 * 3600 * 1000));
      samples.push({
        x: vectorizeFeatures(feat),
        yClass: computeDirectionalClass(r.realized_return_pct),
        realizedReturnPct: Number.isFinite(r.realized_return_pct) ? r.realized_return_pct : 0,
        tsMs: safeTs,
        evaluatedAtMs: safeEvalMs,
        weight: Math.max(0.05, Math.exp((-Math.LN2 * ageDays) / HALF_LIFE_DAYS)),
        replayNetPct: feat._replayResult,
      });
    } catch { /* skip malformed */ }
  }
  // One highly populated cross-section must not outweigh many independent decisions.
  const counts = new Map<number, number>();
  for (const s of samples) { const k = Math.floor(s.tsMs / 300_000); counts.set(k, (counts.get(k) ?? 0) + 1); }
  return samples.map((s) => ({ ...s, weight: s.weight / counts.get(Math.floor(s.tsMs / 300_000))! }));
}

export { evaluatePromotionGate } from './policy-validation';

