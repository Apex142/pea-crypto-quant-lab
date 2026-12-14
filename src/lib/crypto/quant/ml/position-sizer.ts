import {
  DIRECTIONAL_HURDLE_PCT,
  DriftMonitorSummary,
  ExpectedReturnPrediction,
  KellySizingInput,
  KellySizingResult,
  MlTriClassProbs,
  RegimeBanditSummary,
} from "./types";
import { clip } from "./features";
import { PAPER_MIN_ENTRY_USD } from "../../execution/paper-order-policy";

const STRESSED_EXIT_COST_FRAC = 0.0025; // 0.25% stressed exit fee + slippage
const BASE_MAX_SINGLE_WEIGHT = 0.34;
const CONVEX_APLUS_MAX_SINGLE_WEIGHT = 0.42; // A+ aligned setups compound faster
const BASE_MAX_GROSS_EXPOSURE = 0.80;
const CONVEX_APLUS_MAX_GROSS = 0.90;
const BASE_STOP_RISK_BUDGET = 0.028;
const CONVEX_APLUS_STOP_RISK_BUDGET = 0.034;

/**
 * Scientific Asymmetric Fractional Kelly + Stop-Distance Risk Budget + Drift/Bandit Portfolio Sizer.
 * - Normal setups: Quarter-Kelly (0.25x), max 34%/asset, max 80% gross
 * - A+ Aligned High-Conviction Setups (ML ACTIVE + p >= 0.62 + E[r] >= +0.85% + Drift STABLE):
 *   upgrades to 0.40-Kelly up to 42%/asset & 90% gross for maximum convex compounding!
 * A position below the simulation floor is skipped without rounding up.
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
  const { side, equityUsd, cashUsd, currentGrossExposureUsd, requestedAllocPct, stopDistanceFrac, roundTripCostPct = 0 } = input;

  if (![equityUsd, cashUsd, currentGrossExposureUsd, requestedAllocPct, stopDistanceFrac, roundTripCostPct].every(Number.isFinite) ||
      equityUsd <= 0 || cashUsd < 0 || requestedAllocPct <= 0 || currentGrossExposureUsd < 0 || stopDistanceFrac < 0 || roundTripCostPct < 0) {
    return { notionalUsd: 0, kellyFraction: 0, sizingMultiplier: 0, riskCapUsd: 0, reason: "Données de taille ou de risque invalides." };
  }

  const pSide = side === "SHORT" ? probs.pShort : probs.pLong;
  const edge = side === "SHORT" ? probs.edgeShort : probs.edgeLong;
  const isAPlusConvex =
    promotionStatus === "ACTIVE" &&
    drift.status === "STABLE" &&
    pSide >= 0.62 &&
    expRet.expectedNetReturnPct >= 0.85 &&
    bandit.sizingTilt >= 1.0;

  const maxAssetW = isAPlusConvex ? CONVEX_APLUS_MAX_SINGLE_WEIGHT : BASE_MAX_SINGLE_WEIGHT;
  const maxGross = isAPlusConvex ? CONVEX_APLUS_MAX_GROSS : BASE_MAX_GROSS_EXPOSURE;
  const stopRiskBudget = isAPlusConvex ? CONVEX_APLUS_STOP_RISK_BUDGET : BASE_STOP_RISK_BUDGET;
  const kellyScale = isAPlusConvex ? 0.40 : 0.25;

  // 1) Stop-distance risk budget cap (inverse-ATR naturally built-in)
  const effectiveStop = Math.max(0.025, stopDistanceFrac) + Math.max(STRESSED_EXIT_COST_FRAC, roundTripCostPct / 100);
  const riskCapUsd = (equityUsd * stopRiskBudget) / effectiveStop;

  // 2) Gross portfolio exposure remaining budget
  const remainingGrossUsd = Math.max(0, equityUsd * maxGross - currentGrossExposureUsd);

  // 3) Asymmetric Fractional Kelly from Dual-Head E[r] + Calibrated Probability Edge
  const sigmaDec = Math.max(0.015, expRet.residualVolPct / 100);
  const extraCostPct = Math.max(0, roundTripCostPct - DIRECTIONAL_HURDLE_PCT);
  const netDec = Number.isFinite(expRet.lowerBoundNetPct)
    ? Math.max(0, Math.min(expRet.expectedNetReturnPct, expRet.lowerBoundNetPct) - extraCostPct) / 100 : 0;
  const rawKelly = netDec > 0 ? netDec / (sigmaDec * sigmaDec) : 0;
  const fracKelly = clip(kellyScale * rawKelly, 0, maxAssetW);

  let sizingMult = 1.0;
  if (promotionStatus === "ACTIVE") {
    const probScale = edge <= -0.15 ? 0.55 : edge < 0.05 ? 0.85 : edge >= 0.30 ? 1.32 : edge >= 0.15 ? 1.15 : 1.0;
    const kellyBoost = expRet.positiveExpectancy ? clip(0.92 + fracKelly * 0.95, 0.85, 1.25) : 0.8;
    sizingMult = clip(probScale * kellyBoost * bandit.sizingTilt * drift.riskDampener, 0.5, isAPlusConvex ? 1.35 : 1.25);
  } // SHADOW observations never alter mechanical position size.

  const requestedWeight = clip(requestedAllocPct / 100, 0, maxAssetW);
  // The caller has already applied portfolio/stress/crowding scalars. Never undo those
  // reductions with a minimum allocation or a model multiplier greater than one.
  const targetWeight = Math.min(requestedWeight, requestedWeight * sizingMult,
    promotionStatus === "ACTIVE" ? fracKelly : maxAssetW);
  const targetUsd = equityUsd * targetWeight;

  // Strict min across all scientific risk caps — NEVER round UP past risk cap!
  const caps: [number, string][] = [
    [targetUsd, "allocation après réduction du risque"],
    [riskCapUsd, "risque au stop, frais inclus"],
    [remainingGrossUsd, "plafond d’exposition"],
    [cashUsd * 0.96, "cash disponible après réserve"],
  ];
  const [admissibleUsd, limitingCap] = caps.reduce((lowest, cap) => cap[0] < lowest[0] ? cap : lowest);
  const notionalUsd = admissibleUsd >= PAPER_MIN_ENTRY_USD ? Math.floor(admissibleUsd * 100) / 100 : 0;

  return {
    notionalUsd,
    kellyFraction: Number(fracKelly.toFixed(4)),
    sizingMultiplier: Number(sizingMult.toFixed(3)),
    riskCapUsd: Number(riskCapUsd.toFixed(2)),
    reason:
      notionalUsd > 0
        ? `${promotionStatus === "SHADOW" ? "Base mécanique (ML SHADOW)" : `${isAPlusConvex ? "A+ Kelly0.4" : "Kelly¼"}=${(fracKelly * 100).toFixed(1)}%`}, mult=${sizingMult.toFixed(2)}×, capStop=${riskCapUsd.toFixed(1)}$.`
        : `Taille admissible (${Math.floor(admissibleUsd * 100) / 100} $) < ${PAPER_MIN_ENTRY_USD} $ (${limitingCap}), ordre ignoré.`,
  };
}
