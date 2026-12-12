import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { PaperPortfolioProjection } from "../execution/paper-engine";

export interface PortfolioRiskBudget {
  drawdownPct: number;
  drawdownThrottle: number; // g(D) in [0, 1]
  correlatedVolScalar: number; // m_t in [0.55, 1.0]
  stressLossPct: number; // F6: simultaneous gap-through-stop tail loss % of equity
  stressBudgetScalar: number; // scales down if simultaneous crash loss > 12% equity
  combinedRiskScalar: number; // m_t * g(D) * stressBudgetScalar
  circuitBreakerActive: boolean;
  estimatedPortfolioDailyVolPct: number;
  reason: string;
}

const CRYPTO_INTRA_CORR = 0.65;
const TARGET_DAILY_PORTFOLIO_VOL_PCT = 3.2;
const MAX_SIMULTANEOUS_STRESS_LOSS_PCT = 12.0; // F6: ruin prevention under simultaneous 1.5x stop gap crash

export function computePortfolioRiskBudget(params: {
  portfolio: PaperPortfolioProjection;
  sigBySym: Map<string, IntradayBreakoutSignal>;
  candidateAtr4hPct?: number;
  candidateWeightFrac?: number;
  candidateSide?: "LONG" | "SHORT";
}): PortfolioRiskBudget {
  const { portfolio, sigBySym, candidateAtr4hPct = 3.5, candidateWeightFrac = 0.25, candidateSide = "LONG" } = params;
  const dd = Math.max(0, -portfolio.drawdownFromInitialPct);

  let drawdownThrottle = 1.0;
  let circuitBreakerActive = false;
  if (dd >= 28.0) {
    drawdownThrottle = 0.0;
    circuitBreakerActive = true;
  } else if (dd >= 15.0) {
    // Recovery Floor: micro-sizing (0.25x) avoids permanent zombie deadlock while keeping risk <= 0.5%/trade
    drawdownThrottle = 0.25;
  } else if (dd >= 6.0) {
    drawdownThrottle = Number(Math.max(0.35, 1.0 - ((dd - 6.0) / 9.0) * 0.65).toFixed(3));
  }

  const atrToDailySigma = (atr4hPct: number) => Math.max(1.2, atr4hPct * 1.55);
  const exposures: Array<{ signedWeight: number; dailySigmaPct: number; stopGapLossPct: number }> = portfolio.positions.map((p) => {
    const sig = sigBySym.get(p.symbol.toUpperCase());
    const sign = p.direction === "SHORT" ? -1 : 1;
    const rawStopDistPct =
      p.stopLossUsd && p.lastPriceUsd > 0
        ? Math.max(2.5, (Math.abs(p.lastPriceUsd - p.stopLossUsd) / p.lastPriceUsd) * 100)
        : Math.max(5.0, (sig?.atr4hPct ?? 3.5) * 2.5);
    return {
      signedWeight: sign * (p.weightPct / 100),
      dailySigmaPct: atrToDailySigma(sig?.atr4hPct ?? 3.5),
      stopGapLossPct: rawStopDistPct * 1.5, // 1.5x stop-gap stress scenario
    };
  });

  if (candidateWeightFrac > 0) {
    exposures.push({
      signedWeight: (candidateSide === "SHORT" ? -1 : 1) * candidateWeightFrac,
      dailySigmaPct: atrToDailySigma(candidateAtr4hPct),
      stopGapLossPct: Math.max(4.5, candidateAtr4hPct * 2.2) * 1.5,
    });
  }

  let portVar = 0;
  let longStressLossPct = 0;
  let shortStressLossPct = 0;
  for (let i = 0; i < exposures.length; i++) {
    const loss = Math.abs(exposures[i].signedWeight) * exposures[i].stopGapLossPct;
    if (exposures[i].signedWeight >= 0) longStressLossPct += loss;
    else shortStressLossPct += loss;
    for (let j = 0; j < exposures.length; j++) {
      const corr = i === j ? 1.0 : CRYPTO_INTRA_CORR;
      portVar += exposures[i].signedWeight * exposures[j].signedWeight * exposures[i].dailySigmaPct * exposures[j].dailySigmaPct * corr;
    }
  }

  const stressLossPct = Number(Math.max(longStressLossPct, shortStressLossPct).toFixed(2));
  const stressBudgetScalar =
    stressLossPct > MAX_SIMULTANEOUS_STRESS_LOSS_PCT
      ? Number(Math.max(0.45, MAX_SIMULTANEOUS_STRESS_LOSS_PCT / stressLossPct).toFixed(3))
      : 1.0;

  const estimatedPortfolioDailyVolPct = Number(Math.sqrt(Math.max(0, portVar)).toFixed(2));
  const correlatedVolScalar =
    estimatedPortfolioDailyVolPct > TARGET_DAILY_PORTFOLIO_VOL_PCT
      ? Number(Math.max(0.55, TARGET_DAILY_PORTFOLIO_VOL_PCT / estimatedPortfolioDailyVolPct).toFixed(3))
      : 1.0;

  const combinedRiskScalar = Number((drawdownThrottle * correlatedVolScalar * stressBudgetScalar).toFixed(3));
  const reason = circuitBreakerActive
    ? `[Circuit-Breaker Drawdown] DD=${dd.toFixed(1)}% >= 28% → arrêt d'urgence (réinitialisation explicite requise).`
    : dd >= 15.0
    ? `[Mode Récupération 0.25×] DD=${dd.toFixed(1)}% (15-28%) → micro-sizing actif (vol=${estimatedPortfolioDailyVolPct}%/j, stressGap=${stressLossPct}%).`
    : combinedRiskScalar < 0.98
    ? `Budget Risque Portefeuille : ${combinedRiskScalar}× (DD=${dd.toFixed(1)}%, vol=${estimatedPortfolioDailyVolPct}%/j, stressGap=${stressLossPct}%).`
    : `Budget Risque Portefeuille sain (DD=${dd.toFixed(1)}%, vol=${estimatedPortfolioDailyVolPct}%/j, stressGap=${stressLossPct}%).`;

  return {
    drawdownPct: Number(dd.toFixed(2)),
    drawdownThrottle,
    correlatedVolScalar,
    stressLossPct,
    stressBudgetScalar,
    combinedRiskScalar,
    circuitBreakerActive,
    estimatedPortfolioDailyVolPct,
    reason,
  };
}
