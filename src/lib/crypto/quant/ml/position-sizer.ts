import {
  DriftMonitorSummary,
  ExpectedReturnPrediction,
  KellySizingInput,
  KellySizingResult,
  MlTriClassProbs,
  RegimeBanditSummary,
} from "./types";
import { clip } from "./features";

const STRESSED_EXIT_COST_FRAC = 0.0025; // 0.25% stressed exit fee + slippage
const MAX_SINGLE_ASSET_WEIGHT = 0.34; // 34% cap per position
const MAX_GROSS_PORTFOLIO_EXPOSURE = 0.78; // 78% max gross exposure (22% dry powder buffer)
const MAX_STOP_RISK_BUDGET_FRAC = 0.028; // 2.8% max equity loss per stopped trade

/**
 * Scientific Fractional Kelly + Stop-Distance Risk Budget + Drift/Bandit Portfolio Sizer.
 * Never rounds up past the stop risk cap; if admissible size < $10 minimum notional, returns 0 (stay cash).
 */
export function computeScientificKellySizing(params: {
  input: KellySizingInput;
  promotionStatus: "SHADOW" | "ACTIVE";
  probs: MlTriClassProbs;
  expRet: ExpectedReturnPrediction;
  bandit: RegimeBanditSummary;
  drift: DriftMonitorSummary;
}): KellySizingResult {
  const { input, promotionStatus, probs, expRet, bandit, drift } = params;
  const { side, equityUsd, cashUsd, currentGrossExposureUsd, requestedAllocPct, stopDistanceFrac } = input;

  if (equityUsd <= 0 || cashUsd < 10) {
    return { notionalUsd: 0, kellyFraction: 0, sizingMultiplier: 0, riskCapUsd: 0, reason: "Cash insuffisant (< 10 $)." };
  }

  // 1) Stop-distance risk budget cap (inverse-ATR scaling naturally built-in)
  const effectiveStop = Math.max(0.025, stopDistanceFrac) + STRESSED_EXIT_COST_FRAC;
  const riskCapUsd = (equityUsd * MAX_STOP_RISK_BUDGET_FRAC) / effectiveStop;

  // 2) Gross portfolio exposure remaining budget
  const remainingGrossUsd = Math.max(0, equityUsd * MAX_GROSS_PORTFOLIO_EXPOSURE - currentGrossExposureUsd);

  // 3) Quarter-Kelly sizing from Dual-Head Expected Return + Calibrated Probability Edge
  const edge = side === "SHORT" ? probs.edgeShort : probs.edgeLong;
  const sigmaDec = Math.max(0.015, expRet.residualVolPct / 100);
  const netDec = expRet.expectedNetReturnPct / 100;
  const rawKelly = netDec > 0 ? netDec / (sigmaDec * sigmaDec) : 0;
  const quarterKelly = clip(0.25 * rawKelly, 0, MAX_SINGLE_ASSET_WEIGHT);

  let sizingMult = 1.0;
  if (promotionStatus === "ACTIVE") {
    const probScale = edge <= -0.15 ? 0.55 : edge < 0.05 ? 0.85 : edge >= 0.25 ? 1.25 : edge >= 0.12 ? 1.1 : 1.0;
    const kellyBoost = expRet.positiveExpectancy ? clip(0.9 + quarterKelly * 0.9, 0.85, 1.2) : 0.8;
    sizingMult = clip(probScale * kellyBoost * bandit.sizingTilt * drift.riskDampener, 0.5, 1.25);
  } else {
    sizingMult = clip(bandit.sizingTilt * drift.riskDampener, 0.75, 1.1);
  }

  const requestedWeight = clip(requestedAllocPct / 100, 0.12, MAX_SINGLE_ASSET_WEIGHT);
  const targetWeight = clip(requestedWeight * sizingMult, 0.1, MAX_SINGLE_ASSET_WEIGHT);
  const targetUsd = equityUsd * targetWeight;

  // Strict min across all scientific risk caps — NEVER round UP past risk cap!
  const admissibleUsd = Math.min(targetUsd, riskCapUsd, remainingGrossUsd, cashUsd * 0.95);
  const notionalUsd = admissibleUsd >= 10 ? Math.floor(admissibleUsd * 100) / 100 : 0;

  return {
    notionalUsd,
    kellyFraction: Number(quarterKelly.toFixed(4)),
    sizingMultiplier: Number(sizingMult.toFixed(3)),
    riskCapUsd: Number(riskCapUsd.toFixed(2)),
    reason:
      notionalUsd >= 10
        ? `Kelly¼=${(quarterKelly * 100).toFixed(1)}%, mult=${sizingMult.toFixed(2)}×, capStop=${riskCapUsd.toFixed(1)}$ (drift ${drift.status}).`
        : `Taille admissible (${admissibleUsd.toFixed(2)} $) < 10 $ minimum — reste en cash.`,
  };
}
