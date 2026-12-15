import {
  BanditArmId,
  BanditArmStats,
  DIRECTIONAL_HURDLE_PCT,
  MlFeatureVector,
  RegimeBanditSummary,
} from "./types";
import { EvaluatedExperienceRow } from "./experience-repo";
import type { MarketReplayPlan } from "./opportunity-replay";

const BANDIT_HALF_LIFE_HOURS = 48;
const DOWNSIDE_RISK_AVERSION = 0.25; // Quadratic Sortino penalty on negative net returns

function classifyArm(row: EvaluatedExperienceRow, feat: Partial<MlFeatureVector>): { arm: BanditArmId; shadowScale: number } {
  const act = row.decision_action;
  const shadowBlocked = (feat as { _shadowBlockedSide?: string })._shadowBlockedSide;
  if (act === "SHADOW_BLOCKED_SHORT" || shadowBlocked === "SHORT") return { arm: "BREAKDOWN_SHORT", shadowScale: 0.5 };
  if (act === "SHADOW_BLOCKED_LONG" || shadowBlocked === "LONG") return { arm: "MEAN_REVERT_LONG", shadowScale: 0.5 };
  if (act === "SHORT") return { arm: "BREAKDOWN_SHORT", shadowScale: 1.0 };
  if (act === "BUY") {
    return {
      arm:
        (feat.breakout4h ?? 0) >= 0.5 || (feat.dispersionPct ?? 0) >= 2.2
          ? "MOMENTUM_LONG"
          : "MEAN_REVERT_LONG",
      shadowScale: 1.0,
    };
  }
  if (act === "HOLD") {
    const dir = (feat as { _positionDirection?: string })._positionDirection;
    return { arm: dir === "SHORT" ? "BREAKDOWN_SHORT" : "MOMENTUM_LONG", shadowScale: 1.0 };
  }
  return { arm: "DEFENSIVE_CASH", shadowScale: 1.0 };
}

/**
 * Risk-Penalized Economic Utility:
 * U_t = r_net - lambda * min(0, r_net)^2 (Sortino downside penalty).
 * DEFENSIVE_CASH has strictly 0.0 utility (zero artificial win-rate bias!).
 */
function computeEconomicReward(arm: BanditArmId, realizedRetPct: number): { netRet: number; utility: number } {
  const cost = DIRECTIONAL_HURDLE_PCT;
  if (arm === "DEFENSIVE_CASH") {
    return { netRet: 0, utility: 0 };
  }
  const netRet =
    arm === "BREAKDOWN_SHORT" ? -realizedRetPct - cost : realizedRetPct - cost;
  const downside = Math.min(0, netRet);
  const utility = netRet - DOWNSIDE_RISK_AVERSION * downside * downside;
  return { netRet, utility };
}

/**
 * Economic Utility Discounted UCB1 Contextual Bandit over 4 tactical arms.
 * Adapts policy preference & sizing tilt using time-decayed Sortino-penalized net utility (48h half-life),
 * incorporating zero-risk shadow counterfactual observations (0.5x weight) so blocked arms recover automatically!
 */
export function computeRegimeBandit(evalRows: EvaluatedExperienceRow[]): RegimeBanditSummary {
  const allArms: BanditArmId[] = ["MOMENTUM_LONG", "MEAN_REVERT_LONG", "BREAKDOWN_SHORT", "DEFENSIVE_CASH"];
  const acc = new Map<
    BanditArmId,
    { pulls: number; weightSum: number; winWeight: number; retWeightSum: number; utilWeightSum: number }
  >(allArms.map((a) => [a, { pulls: 0, weightSum: 0, winWeight: 0, retWeightSum: 0, utilWeightSum: 0 }]));

  const nowMs = Date.now();
  let totalDiscountedPulls = 0;

  for (const row of evalRows) {
    let feat: Partial<MlFeatureVector> & {
      _replayPlan?: MarketReplayPlan;
      _replayResult?: { long: number | null; short: number | null };
    } = {};
    try {
      feat = JSON.parse(row.features_json);
    } catch {
      // ignore malformed JSON
    }
    const replay = feat._replayResult;
    if (replay && ["SELL", "COVER", "HOLD"].includes(row.decision_action)) continue;
    const blockedSide = replay && feat._replayPlan?.blockReason && row.decision_action === "SKIP"
      ? feat._replayPlan.intendedAction : null;
    const result = blockedSide === "BUY" || blockedSide === "SHORT"
      ? { arm: classifyArm({ ...row, decision_action: blockedSide }, feat).arm, shadowScale: 0.5 }
      : classifyArm(row, feat);
    const { arm, shadowScale } = result;
    const tsMs = new Date(row.created_at).getTime();
    const ageHours = Math.max(0, (nowMs - (Number.isFinite(tsMs) ? tsMs : nowMs)) / 3_600_000);
    const w = Math.max(0.05, Math.exp((-Math.LN2 * ageHours) / BANDIT_HALF_LIFE_HOURS)) * shadowScale;
    const replayReturn = replay ? arm === "DEFENSIVE_CASH" ? 0 : arm === "BREAKDOWN_SHORT" ? replay.short : replay.long : undefined;
    if (replayReturn === null) continue;
    const { netRet, utility } = replayReturn === undefined ? computeEconomicReward(arm, row.realized_return_pct)
      : { netRet: replayReturn, utility: replayReturn - DOWNSIDE_RISK_AVERSION * Math.min(0, replayReturn) ** 2 };
    const isWin = arm === "DEFENSIVE_CASH" && !replay
      ? Number(Math.abs(row.realized_return_pct) <= DIRECTIONAL_HURDLE_PCT) : Number(netRet > 0);

    const st = acc.get(arm)!;
    st.pulls += 1;
    st.weightSum += w;
    st.winWeight += w * isWin;
    st.retWeightSum += w * netRet;
    st.utilWeightSum += w * utility;
    totalDiscountedPulls += w;
  }

  const arms: BanditArmStats[] = allArms.map((arm) => {
    const st = acc.get(arm)!;
    const winProb = (st.winWeight + 1.0) / (st.weightSum + 2.0);
    const avgNet = st.weightSum > 0 ? st.retWeightSum / st.weightSum : 0;
    // Bayesian shrinkage of utility toward 0 for unexplored arms
    const avgUtility = st.utilWeightSum / (st.weightSum + 2.0);
    const explore = Math.sqrt((1.0 * Math.log(Math.max(2, totalDiscountedPulls + 2))) / (st.weightSum + 1.5));
    // Pure economic UCB score: normalized utility + bounded UCB exploration bonus
    const ucbScore = Number((0.5 + Math.max(-0.45, Math.min(0.45, avgUtility / 5)) + 0.12 * explore).toFixed(4));
    return {
      arm,
      pulls: st.pulls,
      discountedWinRatePct: Number((winProb * 100).toFixed(1)),
      avgNetReturnPct: Number(avgNet.toFixed(2)),
      economicUtility: Number(avgUtility.toFixed(3)),
      ucbScore,
    };
  });

  const ranked = [...arms].sort((a, b) => b.ucbScore - a.ucbScore);
  const best = ranked[0];
  const sizingTilt =
    best.pulls < 4 || best.arm === "DEFENSIVE_CASH"
      ? 1.0
      : best.economicUtility >= 0.45
      ? 1.15
      : best.economicUtility <= -0.45
      ? 0.85
      : 1.0;

  return {
    recommendedArm: best.arm,
    sizingTilt,
    arms: ranked,
    rationale: `Bandit Économique UCB1 (Sortino, 48h) privilégie ${best.arm} (utilité ${best.economicUtility >= 0 ? "+" : ""}${best.economicUtility}, net ${best.avgNetReturnPct >= 0 ? "+" : ""}${best.avgNetReturnPct} %, WR ${best.discountedWinRatePct} %, ${best.pulls} obs).`,
  };
}
