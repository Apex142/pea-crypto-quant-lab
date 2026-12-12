import {
  BanditArmId,
  BanditArmStats,
  DIRECTIONAL_HURDLE_PCT,
  MlFeatureVector,
  RegimeBanditSummary,
} from "./types";
import { EvaluatedExperienceRow } from "./experience-repo";

const BANDIT_HALF_LIFE_HOURS = 48;

function classifyArm(row: EvaluatedExperienceRow, feat: Partial<MlFeatureVector>): BanditArmId {
  const act = row.decision_action;
  if (act === "SHORT") return "BREAKDOWN_SHORT";
  if (act === "BUY") {
    return (feat.breakout4h ?? 0) >= 0.5 || (feat.dispersionPct ?? 0) >= 2.2
      ? "MOMENTUM_LONG"
      : "MEAN_REVERT_LONG";
  }
  if (act === "HOLD") {
    const dir = (feat as { _positionDirection?: string })._positionDirection;
    return dir === "SHORT" ? "BREAKDOWN_SHORT" : "MOMENTUM_LONG";
  }
  return "DEFENSIVE_CASH";
}

function computeNetReward(arm: BanditArmId, realizedRetPct: number): number {
  const cost = DIRECTIONAL_HURDLE_PCT;
  if (arm === "MOMENTUM_LONG" || arm === "MEAN_REVERT_LONG") {
    return realizedRetPct - cost;
  }
  if (arm === "BREAKDOWN_SHORT") {
    return -realizedRetPct - cost;
  }
  // DEFENSIVE_CASH rewarded positively if market dropped sharply or chopped flat inside fee hurdle
  return Math.abs(realizedRetPct) <= cost ? 0.15 : realizedRetPct < -1.5 ? 0.4 : -Math.max(0, realizedRetPct - 2.0) * 0.2;
}

/**
 * Discounted UCB1 Contextual Bandit over 4 tactical trading arms.
 * Continuously adapts policy preference & sizing tilt from real-time evaluated net returns
 * with exponential decay (48h half-life) so non-stationary crypto regime shifts adapt fast!
 */
export function computeRegimeBandit(evalRows: EvaluatedExperienceRow[]): RegimeBanditSummary {
  const allArms: BanditArmId[] = ["MOMENTUM_LONG", "MEAN_REVERT_LONG", "BREAKDOWN_SHORT", "DEFENSIVE_CASH"];
  const acc = new Map<
    BanditArmId,
    { pulls: number; weightSum: number; winWeight: number; retWeightSum: number }
  >(allArms.map((a) => [a, { pulls: 0, weightSum: 0, winWeight: 0, retWeightSum: 0 }]));

  const nowMs = Date.now();
  let totalDiscountedPulls = 0;

  for (const row of evalRows) {
    let feat: Partial<MlFeatureVector> = {};
    try {
      feat = JSON.parse(row.features_json) as Partial<MlFeatureVector>;
    } catch {
      // ignore malformed JSON
    }
    const arm = classifyArm(row, feat);
    const tsMs = new Date(row.created_at).getTime();
    const ageHours = Math.max(0, (nowMs - (Number.isFinite(tsMs) ? tsMs : nowMs)) / 3_600_000);
    const w = Math.max(0.05, Math.exp((-Math.LN2 * ageHours) / BANDIT_HALF_LIFE_HOURS));
    const netRet = computeNetReward(arm, row.realized_return_pct);
    const isWin = netRet > 0 ? 1 : 0;

    const st = acc.get(arm)!;
    st.pulls += 1;
    st.weightSum += w;
    st.winWeight += w * isWin;
    st.retWeightSum += w * netRet;
    totalDiscountedPulls += w;
  }

  const arms: BanditArmStats[] = allArms.map((arm) => {
    const st = acc.get(arm)!;
    // Bayesian Beta(2, 2) smoothing so unexplored arms start neutral (50%) and get fair UCB exploration
    const winProb = (st.winWeight + 1.0) / (st.weightSum + 2.0);
    const avgNet = st.weightSum > 0 ? st.retWeightSum / st.weightSum : 0;
    const explore = Math.sqrt((1.2 * Math.log(Math.max(2, totalDiscountedPulls + 2))) / (st.weightSum + 1.0));
    const ucbScore = Number((winProb + Math.max(-0.2, Math.min(0.25, avgNet / 10)) + 0.15 * explore).toFixed(4));
    return {
      arm,
      pulls: st.pulls,
      discountedWinRatePct: Number((winProb * 100).toFixed(1)),
      avgNetReturnPct: Number(avgNet.toFixed(2)),
      ucbScore,
    };
  });

  const ranked = [...arms].sort((a, b) => b.ucbScore - a.ucbScore);
  const best = ranked[0];
  const sizingTilt =
    best.pulls < 4
      ? 1.0
      : best.avgNetReturnPct >= 0.8
      ? 1.15
      : best.avgNetReturnPct <= -0.6
      ? 0.85
      : 1.0;

  return {
    recommendedArm: best.arm,
    sizingTilt,
    arms: ranked,
    rationale: `Bandit UCB1 (demi-vie 48h) privilégie ${best.arm} (WR ${best.discountedWinRatePct} %, net moyen ${best.avgNetReturnPct >= 0 ? "+" : ""}${best.avgNetReturnPct} %, ${best.pulls} obs).`,
  };
}
