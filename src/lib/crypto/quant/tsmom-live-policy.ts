import { computeMultiSpeedTsmomForecast } from "./tsmom-forecast";

export type TsmomPolicyProfileId = "PRUDENT_14" | "DYNAMIQUE_35";

export interface TsmomPolicyProfile {
  id: TsmomPolicyProfileId;
  label: string;
  horizons: readonly number[];
  targetAnnVol: number;
  maxWeightPerAsset: number;
  maxGrossExposure: number;
  maxPositions: number;
  minConviction: number;
  bufferFrac: number;
  minBand: number;
  perSideFeeBps: number;
  allowShort: boolean;
}

export const TSMOM_POLICY_PROFILES: Readonly<Record<TsmomPolicyProfileId, TsmomPolicyProfile>> = {
  PRUDENT_14: {
    id: "PRUDENT_14",
    label: "PRUDENT (Vol-Target 14 % · TSMOM 10/30/60j · OKX Spot)",
    horizons: [10, 30, 60],
    targetAnnVol: 0.14,
    maxWeightPerAsset: 0.20,
    maxGrossExposure: 0.85,
    maxPositions: 5,
    minConviction: 0.45,
    bufferFrac: 0.40,
    minBand: 0.04,
    perSideFeeBps: 20,
    allowShort: false,
  },
  DYNAMIQUE_35: {
    id: "DYNAMIQUE_35",
    label: "DYNAMIQUE (Vol-Target 35 % · TSMOM 10/30/60j · Top 4 OKX Spot)",
    horizons: [10, 30, 60],
    targetAnnVol: 0.35,
    maxWeightPerAsset: 0.30,
    maxGrossExposure: 0.90,
    maxPositions: 4,
    minConviction: 0.45,
    bufferFrac: 0.40,
    minBand: 0.05,
    perSideFeeBps: 20,
    allowShort: false,
  },
};

export interface TsmomAssetDecision {
  symbol: string;
  action: "BUY" | "SELL" | "HOLD";
  prevWeight: number;
  targetWeight: number;
  forecast: number;
  dailySigma: number;
  reason: string;
}

export interface TsmomPolicyStepResult {
  profileId: TsmomPolicyProfileId;
  volScalar: number;
  targetWeights: Map<string, number>;
  unscaledWeights: Map<string, number>;
  decisions: TsmomAssetDecision[];
  totalTargetExposure: number;
}

/**
 * Shared Causal Research-to-Live TSMOM Policy (<= 160 lines):
 * Used IDENTICALLY by the multi-year OKX Spot validator AND the live autonomous engine.
 * - Strictly closed daily bars up to bar t (zero look-ahead).
 * - Spot-only (LONG or 100% CASH in bear crashes, zero leverage/shorting).
 * - Carver relative position buffer + minOrderUsd feasibility check to crush fee churn.
 */
export function computeTsmomTargetAllocation(params: {
  profile: TsmomPolicyProfile;
  closesBySym: ReadonlyMap<string, number[]>;
  endIdxBySym?: ReadonlyMap<string, number>;
  currentWeights: ReadonlyMap<string, number>;
  laggedUnscaledAnnVol: number;
  equityUsd: number;
  minOrderUsd?: number;
}): TsmomPolicyStepResult {
  const { profile, closesBySym, endIdxBySym, currentWeights, laggedUnscaledAnnVol, equityUsd } = params;
  const minOrderUsd = params.minOrderUsd ?? 5;
  const maxH = Math.max(...profile.horizons);
  const scored: Array<{ sym: string; forecast: number; dailySigma: number; rawWeight: number }> = [];

  for (const [sym, closes] of closesBySym) {
    const endIdx = endIdxBySym?.get(sym) ?? closes.length - 1;
    if (endIdx < maxH || endIdx < 20 || endIdx >= closes.length) continue;
    const res = computeMultiSpeedTsmomForecast({
      closes,
      endIdx,
      horizons: profile.horizons,
      shortCap: 0, // Spot-only: 0% risky exposure (100% cash) on negative trends
      targetDailyVol: profile.targetAnnVol / Math.sqrt(365),
      universeSize: Math.max(profile.maxPositions, 4),
      ddThrottle: 1.0,
    });
    const isHeld = (currentWeights.get(sym) ?? 0) > 0.015;
    const minKeep = isHeld ? profile.minConviction * 0.55 : profile.minConviction;
    if (res.forecast < minKeep) continue;
    const invVolWeight = (res.forecast * (0.045 / Math.max(0.015, res.dailySigma))) / Math.sqrt(profile.maxPositions);
    const rawWeight = Math.min(profile.maxWeightPerAsset, Math.max(0, invVolWeight));
    if (rawWeight > 0) scored.push({ sym, forecast: res.forecast, dailySigma: res.dailySigma, rawWeight });
  }

  // Rank hysteresis: retain still-trending held coins before filling remaining slots with top-K leaders (crushes churn!)
  scored.sort((a, b) => b.forecast / b.dailySigma - a.forecast / a.dailySigma);
  const keptHeld = scored.filter((x) => (currentWeights.get(x.sym) ?? 0) > 0.015);
  const fresh = scored.filter((x) => (currentWeights.get(x.sym) ?? 0) <= 0.015);
  const topLeaders = [...keptHeld, ...fresh].slice(0, profile.maxPositions);

  const unscaledWeights = new Map<string, number>();
  let grossU = 0;
  for (const item of topLeaders) {
    unscaledWeights.set(item.sym, item.rawWeight);
    grossU += item.rawWeight;
  }
  const uScale = grossU > profile.maxGrossExposure ? profile.maxGrossExposure / grossU : 1.0;
  const volScalar = Math.min(1.0, profile.targetAnnVol / Math.max(0.08, laggedUnscaledAnnVol));

  const allSyms = new Set<string>([...currentWeights.keys(), ...topLeaders.map((l) => l.sym)]);
  const scoreBySym = new Map(topLeaders.map((l) => [l.sym, l]));
  const targetWeights = new Map<string, number>();
  const decisions: TsmomAssetDecision[] = [];

  for (const sym of allSyms) {
    const prevW = Math.max(0, currentWeights.get(sym) ?? 0);
    const meta = scoreBySym.get(sym);
    const desiredW = meta ? Math.min(profile.maxWeightPerAsset, meta.rawWeight * uScale * volScalar) : 0;
    const band = Math.max(profile.minBand, profile.bufferFrac * Math.max(desiredW, prevW));
    const fullExit = desiredW === 0 && prevW > 0.015;
    const needsRebal = fullExit || Math.abs(desiredW - prevW) > band;

    let nextW = prevW;
    let action: TsmomAssetDecision["action"] = "HOLD";
    let reason = prevW > 0 ? "Position maintenue dans la bande anti-frais de Carver." : "Hors top leaders TSMOM (cash protégé).";

    if (needsRebal) {
      const deltaUsd = Math.abs(desiredW - prevW) * equityUsd;
      if (fullExit) {
        nextW = 0;
        action = "SELL";
        reason = `Signal TSMOM [${profile.horizons.join("/")}j] retombé sous ${profile.minConviction} → retour cash.`;
      } else if (deltaUsd >= minOrderUsd && desiredW * equityUsd >= minOrderUsd) {
        nextW = Number(desiredW.toFixed(4));
        action = nextW > prevW ? "BUY" : "SELL";
        reason = `TSMOM ${profile.id} (f=${meta?.forecast.toFixed(2) ?? 0}, σ=${((meta?.dailySigma ?? 0) * 100).toFixed(1)}%/j, volScalar=${volScalar.toFixed(2)}×).`;
      }
    }

    if (nextW > 0) targetWeights.set(sym, nextW);
    if (action !== "HOLD" || prevW > 0) {
      decisions.push({
        symbol: sym,
        action,
        prevWeight: Number(prevW.toFixed(4)),
        targetWeight: Number(nextW.toFixed(4)),
        forecast: meta?.forecast ?? 0,
        dailySigma: meta?.dailySigma ?? 0,
        reason,
      });
    }
  }

  let totalTargetExposure = 0;
  for (const w of targetWeights.values()) totalTargetExposure += w;
  return {
    profileId: profile.id,
    volScalar: Number(volScalar.toFixed(3)),
    targetWeights,
    unscaledWeights,
    decisions,
    totalTargetExposure: Number(totalTargetExposure.toFixed(4)),
  };
}
