import crypto from "crypto";
import { computeBoursoBankFeeMicro, eurToMicro } from "../money";

export type GlidepathTier = "A" | "B" | "C";
export type RegimeState = "GREEN" | "RED";
export type StrategyProfile = "SERENITE" | "EQUILIBRE" | "DYNAMIQUE";

export const STRATEGY_PROFILES: Record<
  StrategyProfile,
  { id: StrategyProfile; label: string; maxCl2Weight: number; maxDrawdownWarning: string }
> = {
  SERENITE: {
    id: "SERENITE",
    label: "Sérénité (100 % WPEA ×1)",
    maxCl2Weight: 0,
    maxDrawdownWarning: "-34 %",
  },
  EQUILIBRE: {
    id: "EQUILIBRE",
    label: "Équilibré / Moyenne (70 % WPEA / 30 % CL2)",
    maxCl2Weight: 0.3,
    maxDrawdownWarning: "-36 %",
  },
  DYNAMIQUE: {
    id: "DYNAMIQUE",
    label: "Dynamique Glidepath Statique (40 % WPEA / 60 % CL2)",
    maxCl2Weight: 0.6,
    maxDrawdownWarning: "-38 %",
  },
};

export interface TierConfig {
  tier: GlidepathTier;
  maxThresholdEur: number;
  wpeaWeight: number;
  cl2Weight: number;
  grossExposureGreen: number;
  grossExposureRed: number;
}

export const GLIDEPATH_TIERS: Record<GlidepathTier, TierConfig> = {
  A: {
    tier: "A",
    maxThresholdEur: 10_000,
    wpeaWeight: 0.4,
    cl2Weight: 0.6,
    grossExposureGreen: 1.6,
    grossExposureRed: 0.4,
  },
  B: {
    tier: "B",
    maxThresholdEur: 30_000,
    wpeaWeight: 0.65,
    cl2Weight: 0.35,
    grossExposureGreen: 1.35,
    grossExposureRed: 0.65,
  },
  C: {
    tier: "C",
    maxThresholdEur: Number.POSITIVE_INFINITY,
    wpeaWeight: 0.85,
    cl2Weight: 0.15,
    grossExposureGreen: 1.15,
    grossExposureRed: 0.85,
  },
};

export interface RegimeSignalResult {
  regime: RegimeState;
  sma200: number | null;
  ratio: number | null;
  rv20Annualized: number | null;
  rv20Triggered: boolean;
  consecutiveBelow: number;
  consecutiveAbove: number;
  reason: string;
}

/**
 * Computes SMA200 with hysteresis (-2% / +1%, 3 consecutive common full sessions)
 * and RV20 annualized realized volatility (log-returns, 20 sessions).
 */
export function evaluateRegimeSeries(
  closes: number[],
  params: {
    smaWindow?: number;
    offThreshold?: number;
    onThreshold?: number;
    confirmDays?: number;
    rvHigh?: number;
    rvLow?: number;
  } = {}
): RegimeSignalResult {
  const smaWindow = params.smaWindow ?? 200;
  const offThreshold = params.offThreshold ?? 0.98;
  const onThreshold = params.onThreshold ?? 1.01;
  const confirmDays = params.confirmDays ?? 3;
  const rvHigh = params.rvHigh ?? 0.3;
  const rvLow = params.rvLow ?? 0.2;

  if (closes.length < smaWindow) {
    return {
      regime: "RED",
      sma200: null,
      ratio: null,
      rv20Annualized: null,
      rv20Triggered: false,
      consecutiveBelow: 0,
      consecutiveAbove: 0,
      reason: `Historique insuffisant (${closes.length}/${smaWindow} séances) — Fail-Safe ROUGE.`,
    };
  }

  let regime: RegimeState = "GREEN";
  let consecutiveBelow = 0;
  let consecutiveAbove = 0;
  let lastSma = 0;
  let lastRatio = 1;

  for (let i = smaWindow - 1; i < closes.length; i++) {
    let sum = 0;
    for (let j = i - smaWindow + 1; j <= i; j++) {
      sum += closes[j];
    }
    lastSma = sum / smaWindow;
    lastRatio = closes[i] / lastSma;

    if (lastRatio <= offThreshold) {
      consecutiveBelow++;
      consecutiveAbove = 0;
    } else if (lastRatio >= onThreshold) {
      consecutiveAbove++;
      consecutiveBelow = 0;
    } else {
      consecutiveBelow = 0;
      consecutiveAbove = 0;
    }

    if (regime === "GREEN" && consecutiveBelow >= confirmDays) {
      regime = "RED";
    } else if (regime === "RED" && consecutiveAbove >= confirmDays) {
      regime = "GREEN";
    }
  }

  // RV20 annualized volatility (20 log-returns)
  let rv20Annualized: number | null = null;
  let rv20Triggered = false;
  if (closes.length >= 26) {
    const computeRvAt = (endIdx: number) => {
      const logRets: number[] = [];
      for (let k = endIdx - 19; k <= endIdx; k++) {
        logRets.push(Math.log(closes[k] / closes[k - 1]));
      }
      const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
      const variance =
        logRets.reduce((acc, r) => acc + Math.pow(r - mean, 2), 0) / (logRets.length - 1);
      return Math.sqrt(252 * variance);
    };

    let rvStateHigh = false;
    let highCount = 0;
    let lowCount = 0;
    for (let idx = Math.max(20, closes.length - 30); idx < closes.length; idx++) {
      const rv = computeRvAt(idx);
      rv20Annualized = rv;
      if (rv >= rvHigh) {
        highCount++;
        lowCount = 0;
      } else if (rv <= rvLow) {
        lowCount++;
        highCount = 0;
      } else {
        highCount = 0;
        lowCount = 0;
      }
      if (!rvStateHigh && highCount >= 2) rvStateHigh = true;
      if (rvStateHigh && lowCount >= 5) rvStateHigh = false;
    }
    rv20Triggered = rvStateHigh;
  }

  return {
    regime,
    sma200: lastSma,
    ratio: lastRatio,
    rv20Annualized,
    rv20Triggered,
    consecutiveBelow,
    consecutiveAbove,
    reason:
      regime === "GREEN"
        ? `État VERT (GO) : ratio P/SMA200 = ${lastRatio.toFixed(4)} (seuil sortie ≤ ${offThreshold}).`
        : `État ROUGE (WAIT défensif) : ratio P/SMA200 = ${lastRatio.toFixed(4)} (seuil réentrée ≥ ${onThreshold}).`,
  };
}

/**
 * Irreversible Glidepath ratchet (A -> B -> C, never backward).
 */
export function resolveIrreversibleTier(params: {
  currentTier: GlidepathTier;
  cumulativeDepositsEur: number;
  consecutiveMonthEndsAbove10k: number;
  consecutiveMonthEndsAbove30k: number;
}): GlidepathTier {
  const rank: Record<GlidepathTier, number> = { A: 1, B: 2, C: 3 };
  let next: GlidepathTier = params.currentTier;

  if (params.cumulativeDepositsEur >= 30_000 || params.consecutiveMonthEndsAbove30k >= 2) {
    next = "C";
  } else if (params.cumulativeDepositsEur >= 10_000 || params.consecutiveMonthEndsAbove10k >= 2) {
    if (rank[next] < rank.B) next = "B";
  }

  return rank[next] >= rank[params.currentTier] ? next : params.currentTier;
}

export interface LexicographicAllocationInput {
  tier: GlidepathTier;
  regime: RegimeState;
  phase0GatePassed: boolean;
  depositMicro: number;
  cashCoreFreeMicro: number;
  cashTacticalFreeMicro: number;
  wpeaValueMicro: number;
  cl2ValueMicro: number;
  legacyValueMicro: number;
  wpeaLimitPriceMicro: number;
  cl2LimitPriceMicro: number;
  minOrderMicro: number; // 200 EUR BoursoBank PEA
  isWpeaBoursoMarketsFree?: boolean;
  /** Optional explicit user strategy choice (new-money-only, bounded by Glidepath A/B/C, zero SMA whipsaw). */
  strategyProfile?: StrategyProfile;
}

export interface ProposedOrderCandidate {
  action: "BUY" | "SELL";
  isin: string;
  ticker: string;
  pocket: "CORE" | "TACTICAL";
  qty: number;
  limitPriceMicro: number;
  estimatedFeeMicro: number;
  notionalMicro: number;
  rationale: string;
}

export interface LexicographicAllocationResult {
  orders: ProposedOrderCandidate[];
  coreCashRemainingMicro: number;
  tacticalCashRemainingMicro: number;
  createDatedLotMicro: number;
  verdictLabel: string;
  summary: string;
}

/**
 * V6.2 Lexicographic anti-blocking optimizer for variable monthly deposit C_m >= 0:
 * 1) Maximize EUR effectively invested respecting integer shares and BoursoBank >= 200 EUR floor
 * 2) Minimize post-order weight error vs (w_Core, w_CL2)
 * 3) Fixed tie-breaker: WPEA (Core) first
 */
export function computeMonthlyPlan(input: LexicographicAllocationInput): LexicographicAllocationResult {
  const tierCfg = GLIDEPATH_TIERS[input.tier];

  // Explicit user-selected strategy profile (Codex 20/20 verrous: new-money-only, bounded by Glidepath A/B/C)
  const explicitProfile = input.strategyProfile;
  const forceWpeaOnly = explicitProfile ? explicitProfile === "SERENITE" : !input.phase0GatePassed;

  // 100% WPEA path (either SERENITE chosen by user, or legacy Phase 0 gate closed)
  if (forceWpeaOnly) {
    const totalAvail = input.depositMicro + input.cashCoreFreeMicro + input.cashTacticalFreeMicro;
    const qty = maxExecutableQty(
      totalAvail,
      input.wpeaLimitPriceMicro,
      input.minOrderMicro,
      Boolean(input.isWpeaBoursoMarketsFree)
    );
    if (qty >= 1) {
      const notional = qty * input.wpeaLimitPriceMicro;
      const fee = computeBoursoBankFeeMicro(notional, {
        isBoursoMarketsFreeBuy: Boolean(input.isWpeaBoursoMarketsFree),
      });
      return {
        orders: [
          {
            action: "BUY",
            isin: "IE0002XZSHO1",
            ticker: "WPEA",
            pocket: "CORE",
            qty,
            limitPriceMicro: input.wpeaLimitPriceMicro,
            estimatedFeeMicro: fee,
            notionalMicro: notional,
            rationale:
              explicitProfile === "SERENITE"
                ? "Profil Sérénité sélectionné (flux neuf uniquement, 0 vente) : 100 % WPEA (×1)."
                : "Phase 0 non validée : aucun achat CL2 autorisé. Versement dirigé à 100 % sur le Core WPEA.",
          },
        ],
        coreCashRemainingMicro: totalAvail - notional - fee,
        tacticalCashRemainingMicro: 0,
        createDatedLotMicro: 0,
        verdictLabel:
          explicitProfile === "SERENITE"
            ? "GO — PROFIL SÉRÉNITÉ (100 % WPEA)"
            : "GO — CORE WPEA (GATE PHASE 0 EN ATTENTE)",
        summary: `Achat de ${qty} parts WPEA (${(notional / 1e6).toFixed(2)} €). ${
          explicitProfile === "SERENITE"
            ? "Profil Sérénité (0 % levier, flux neuf uniquement)."
            : "Le levier CL2 reste verrouillé jusqu'au passage du Gate Phase 0."
        }`,
      };
    }

    return {
      orders: [],
      coreCashRemainingMicro: totalAvail,
      tacticalCashRemainingMicro: 0,
      createDatedLotMicro: 0,
      verdictLabel: "WAIT — AGRÉGATION SEUIL 200 €",
      summary: `Espèces disponibles (${(totalAvail / 1e6).toFixed(2)} €) inférieures au seuil minimum ETF BoursoBank (${(input.minOrderMicro / 1e6).toFixed(0)} €). Montant conservé pour agrégation au mois suivant.`,
    };
  }

  // Effective target weights: lower bound between chosen profile and irreversible Glidepath A/B/C ALWAYS wins!
  const effectiveCl2Weight = explicitProfile
    ? Math.min(STRATEGY_PROFILES[explicitProfile].maxCl2Weight, tierCfg.cl2Weight)
    : tierCfg.cl2Weight;
  const effectiveWpeaWeight = Number((1 - effectiveCl2Weight).toFixed(4));

  // RED REGIME (only for legacy SMA200 protocol when no static Glidepath profile is explicitly selected)
  if (!explicitProfile && input.regime === "RED") {
    const coreDeposit = Math.round(input.depositMicro * tierCfg.wpeaWeight);
    const tacticalDeposit = input.depositMicro - coreDeposit;
    const availCore = input.cashCoreFreeMicro + coreDeposit;

    const qtyWpea = maxExecutableQty(
      availCore,
      input.wpeaLimitPriceMicro,
      input.minOrderMicro,
      Boolean(input.isWpeaBoursoMarketsFree)
    );

    const orders: ProposedOrderCandidate[] = [];
    let coreRem = availCore;
    if (qtyWpea >= 1) {
      const notional = qtyWpea * input.wpeaLimitPriceMicro;
      const fee = computeBoursoBankFeeMicro(notional, {
        isBoursoMarketsFreeBuy: Boolean(input.isWpeaBoursoMarketsFree),
      });
      orders.push({
        action: "BUY",
        isin: "IE0002XZSHO1",
        ticker: "WPEA",
        pocket: "CORE",
        qty: qtyWpea,
        limitPriceMicro: input.wpeaLimitPriceMicro,
        estimatedFeeMicro: fee,
        notionalMicro: notional,
        rationale: `Régime ROUGE : part Core (${Math.round(tierCfg.wpeaWeight * 100)} %) investie sur WPEA ; part Tactique mise en Lot Daté (max 3 mois).`,
      });
      coreRem = availCore - notional - fee;
    }

    return {
      orders,
      coreCashRemainingMicro: coreRem,
      tacticalCashRemainingMicro: input.cashTacticalFreeMicro,
      createDatedLotMicro: tacticalDeposit,
      verdictLabel: "WAIT DÉFENSIF — RÉGIME ROUGE (LOT DATÉ)",
      summary:
        tacticalDeposit > 0
          ? `Régime ROUGE : 0 % CL2. Part Tactique (${(tacticalDeposit / 1e6).toFixed(2)} €) placée en Lot Daté (maturité 3 dates mensuelles).`
          : `Régime ROUGE : 0 % CL2. Horloge mensuelle avancée sans nouveau lot.`,
    };
  }

  // GREEN REGIME: Lexicographic optimizer on free cash + C_m
  const totalBudget = input.depositMicro + input.cashCoreFreeMicro + input.cashTacticalFreeMicro;
  const totalPortfolioAfter =
    input.wpeaValueMicro + input.cl2ValueMicro + input.legacyValueMicro + totalBudget;

  if (totalBudget < input.minOrderMicro || totalPortfolioAfter <= 0) {
    return {
      orders: [],
      coreCashRemainingMicro: input.cashCoreFreeMicro + Math.round(input.depositMicro * tierCfg.wpeaWeight),
      tacticalCashRemainingMicro:
        input.cashTacticalFreeMicro + (input.depositMicro - Math.round(input.depositMicro * tierCfg.wpeaWeight)),
      createDatedLotMicro: 0,
      verdictLabel: "WAIT — AGRÉGATION SEUIL 200 €",
      summary: `Budget total disponible (${(totalBudget / 1e6).toFixed(2)} €) inférieur au minimum d'ordre BoursoBank (${(input.minOrderMicro / 1e6).toFixed(0)} €).`,
    };
  }

  // Evaluate 3 candidate modes: (1) Split WPEA+CL2, (2) 100% WPEA, (3) 100% CL2
  const targetWpeaVal = totalPortfolioAfter * effectiveWpeaWeight;
  const targetCl2Val = totalPortfolioAfter * effectiveCl2Weight;
  const deficitWpea = Math.max(0, targetWpeaVal - input.wpeaValueMicro);
  const deficitCl2 = Math.max(0, targetCl2Val - input.cl2ValueMicro);
  const totalDeficit = deficitWpea + deficitCl2;

  const candidates: Array<{
    investedMicro: number;
    weightError: number;
    tieRank: number; // 1 = WPEA-favored, 2 = Split, 3 = CL2-only
    orders: ProposedOrderCandidate[];
    remCore: number;
    remTac: number;
  }> = [];

  const evaluateCandidate = (
    wpeaBudget: number,
    cl2Budget: number,
    tieRank: number
  ) => {
    const qW = maxExecutableQty(
      wpeaBudget,
      input.wpeaLimitPriceMicro,
      input.minOrderMicro,
      Boolean(input.isWpeaBoursoMarketsFree)
    );
    const qC = maxExecutableQty(cl2Budget, input.cl2LimitPriceMicro, input.minOrderMicro, false);

    const nW = qW * input.wpeaLimitPriceMicro;
    const fW = qW > 0 ? computeBoursoBankFeeMicro(nW, { isBoursoMarketsFreeBuy: Boolean(input.isWpeaBoursoMarketsFree) }) : 0;
    const nC = qC * input.cl2LimitPriceMicro;
    const fC = qC > 0 ? computeBoursoBankFeeMicro(nC, { isBoursoMarketsFreeBuy: false }) : 0;

    if (nW + fW + nC + fC > totalBudget) return;
    if (qW === 0 && qC === 0) return;

    const newWpeaWeight = (input.wpeaValueMicro + nW) / totalPortfolioAfter;
    const newCl2Weight = (input.cl2ValueMicro + nC) / totalPortfolioAfter;
    const weightError =
      Math.abs(newWpeaWeight - effectiveWpeaWeight) + Math.abs(newCl2Weight - effectiveCl2Weight);

    const effectiveGross = 1 + effectiveCl2Weight;
    const profileLabel = explicitProfile ? STRATEGY_PROFILES[explicitProfile].label : `Palier ${input.tier} VERT`;

    const orders: ProposedOrderCandidate[] = [];
    if (qW > 0) {
      orders.push({
        action: "BUY",
        isin: "IE0002XZSHO1",
        ticker: "WPEA",
        pocket: "CORE",
        qty: qW,
        limitPriceMicro: input.wpeaLimitPriceMicro,
        estimatedFeeMicro: fW,
        notionalMicro: nW,
        rationale: `${profileLabel} : renforcement Core WPEA (cible ${Math.round(effectiveWpeaWeight * 100)} %).`,
      });
    }
    if (qC > 0) {
      orders.push({
        action: "BUY",
        isin: "FR0010755611",
        ticker: "CL2",
        pocket: "TACTICAL",
        qty: qC,
        limitPriceMicro: input.cl2LimitPriceMicro,
        estimatedFeeMicro: fC,
        notionalMicro: nC,
        rationale: `${profileLabel} : déploiement levier CL2 (cible ${Math.round(effectiveCl2Weight * 100)} %, expo ${effectiveGross.toFixed(2)}x, flux neuf uniquement).`,
      });
    }

    const totalSpent = nW + fW + nC + fC;
    const rem = totalBudget - totalSpent;
    candidates.push({
      investedMicro: nW + nC,
      weightError,
      tieRank,
      orders,
      remCore: Math.round(rem * effectiveWpeaWeight),
      remTac: rem - Math.round(rem * effectiveWpeaWeight),
    });
  };

  // Candidate 1: Proportional split by deficit + clamped split when budget >= 2 * minOrder
  if (totalDeficit > 0) {
    const bW = Math.round(totalBudget * (deficitWpea / totalDeficit));
    const bC = totalBudget - bW;
    evaluateCandidate(bW, bC, 2);
    if (totalBudget >= input.minOrderMicro * 2) {
      const clampedW = Math.min(totalBudget - input.minOrderMicro, Math.max(input.minOrderMicro, bW));
      evaluateCandidate(clampedW, totalBudget - clampedW, 2);
    }
  }
  // Candidate 2: 100% WPEA
  evaluateCandidate(totalBudget, 0, 1);
  // Candidate 3: 100% CL2
  evaluateCandidate(0, totalBudget, 3);

  if (!candidates.length) {
    return {
      orders: [],
      coreCashRemainingMicro: input.cashCoreFreeMicro + Math.round(input.depositMicro * tierCfg.wpeaWeight),
      tacticalCashRemainingMicro:
        input.cashTacticalFreeMicro + (input.depositMicro - Math.round(input.depositMicro * tierCfg.wpeaWeight)),
      createDatedLotMicro: 0,
      verdictLabel: "WAIT — PARTS INDIVISIBLES (< 200 €)",
      summary: `Aucune combinaison de parts entières n'atteint le seuil minimum de ${(input.minOrderMicro / 1e6).toFixed(0)} € avec le budget disponible.`,
    };
  }

  // Lexicographic sort: 1) maximize investedMicro (within 5% bucket or exact), 2) minimize weightError, 3) tieRank
  // Note: to avoid a tiny 2 EUR difference in invested amount overriding a huge 40% weight error when both invest ~100%,
  // we compare invested amount rounded to nearest 20 EUR block OR exact if one is partial vs full.
  const shareTol = Math.max(eurToMicro(35), input.cl2LimitPriceMicro);
  candidates.sort((a, b) => {
    const invDiff = b.investedMicro - a.investedMicro;
    if (Math.abs(invDiff) > shareTol) return invDiff;
    const errDiff = a.weightError - b.weightError;
    if (Math.abs(errDiff) > 1e-6) return errDiff;
    if (invDiff !== 0) return invDiff;
    return a.tieRank - b.tieRank;
  });

  const best = candidates[0];
  const effectiveGrossLabel = (1 + effectiveCl2Weight).toFixed(2);
  return {
    orders: best.orders,
    coreCashRemainingMicro: best.remCore,
    tacticalCashRemainingMicro: best.remTac,
    createDatedLotMicro: 0,
    verdictLabel: explicitProfile
      ? `GO — ${STRATEGY_PROFILES[explicitProfile].label} (${effectiveGrossLabel}x)`
      : `GO — PALIER ${input.tier} VERT (${tierCfg.grossExposureGreen.toFixed(2)}x)`,
    summary: `Optimiseur lexicographique : ${best.orders.length} ordre(s) pour ${(best.investedMicro / 1e6).toFixed(2)} € investis.`,
  };
}

export function maxExecutableQty(
  budgetMicro: number,
  unitLimitPriceMicro: number,
  minOrderMicro: number,
  isBoursoMarketsFree: boolean
): number {
  if (budgetMicro < minOrderMicro || unitLimitPriceMicro <= 0) return 0;
  let qty = Math.floor(budgetMicro / unitLimitPriceMicro);
  while (qty >= 1) {
    const notional = qty * unitLimitPriceMicro;
    const fee = computeBoursoBankFeeMicro(notional, { isBoursoMarketsFreeBuy: isBoursoMarketsFree });
    if (notional >= minOrderMicro && notional + fee <= budgetMicro) {
      return qty;
    }
    qty--;
  }
  return 0;
}

export function computeManifestSha256(payload: Record<string, unknown>): string {
  const canonical = JSON.stringify(payload, Object.keys(payload).sort());
  return crypto.createHash("sha256").update(canonical).digest("hex");
}
