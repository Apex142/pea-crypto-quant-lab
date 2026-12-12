import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { PaperPortfolioProjection } from "../execution/paper-engine";

export interface PortfolioRiskBudget {
  drawdownPct: number;
  drawdownThrottle: number; // g(D) in [0, 1]
  correlatedVolScalar: number; // m_t in [0.55, 1.0]
  combinedRiskScalar: number; // m_t * g(D)
  circuitBreakerActive: boolean;
  estimatedPortfolioDailyVolPct: number;
  reason: string;
}

const CRYPTO_INTRA_CORR = 0.65; // Conservative empirical pairwise altcoin correlation during stress
const TARGET_DAILY_PORTFOLIO_VOL_PCT = 3.2; // Target daily portfolio vol cap for convex 1x spot/short

/**
 * Portfolio-Level Covariance/Vol Budget & Continuous Drawdown Throttle (Codex Priority #3):
 * 1) Continuous Drawdown Throttle g(D):
 *    - D < 6%        -> g(D) = 1.00 (full convex sizing)
 *    - 6% <= D < 15% -> smooth linear de-risking down to 0.35
 *    - D >= 15%      -> g(D) = 0.00 (Circuit Breaker blocks NEW openings; stops/exits stay 100% active)
 * 2) Correlated Portfolio Volatility Scalar m_t:
 *    Estimates combined daily portfolio volatility using shrinkage covariance across open positions
 *    so 3 ultra-volatile coins never silently become 1 concentrated 3x tail bet!
 */
export function computePortfolioRiskBudget(params: {
  portfolio: PaperPortfolioProjection;
  sigBySym: Map<string, IntradayBreakoutSignal>;
  candidateAtr4hPct?: number;
  candidateWeightFrac?: number;
  candidateSide?: "LONG" | "SHORT";
}): PortfolioRiskBudget {
  const { portfolio, sigBySym, candidateAtr4hPct = 3.5, candidateWeightFrac = 0.25, candidateSide = "LONG" } = params;

  // Drawdown from initial or peak (positive number, e.g. 3.27 means -3.27% drawdown)
  const dd = Math.max(0, -portfolio.drawdownFromInitialPct);

  let drawdownThrottle = 1.0;
  let circuitBreakerActive = false;
  if (dd >= 15.0) {
    drawdownThrottle = 0.0;
    circuitBreakerActive = true;
  } else if (dd >= 6.0) {
    // Linear ramp from 1.0 at 6% DD down to 0.35 at 15% DD
    drawdownThrottle = Number(Math.max(0.35, 1.0 - ((dd - 6.0) / 9.0) * 0.65).toFixed(3));
  }

  // Estimate daily volatility of existing + candidate portfolio using shrinkage pairwise correlation (0.65)
  // 1 day = 6 x 4h bars -> daily vol ~ atr4hPct * sqrt(6) * 0.65 (ATR-to-sigma conversion)
  const atrToDailySigma = (atr4hPct: number) => Math.max(1.2, atr4hPct * 1.55);

  const exposures: Array<{ signedWeight: number; dailySigmaPct: number }> = portfolio.positions.map((p) => {
    const sig = sigBySym.get(p.symbol.toUpperCase());
    const sign = p.direction === "SHORT" ? -1 : 1;
    return {
      signedWeight: sign * (p.weightPct / 100),
      dailySigmaPct: atrToDailySigma(sig?.atr4hPct ?? 3.5),
    };
  });

  if (candidateWeightFrac > 0) {
    exposures.push({
      signedWeight: (candidateSide === "SHORT" ? -1 : 1) * candidateWeightFrac,
      dailySigmaPct: atrToDailySigma(candidateAtr4hPct),
    });
  }

  let portVar = 0;
  for (let i = 0; i < exposures.length; i++) {
    for (let j = 0; j < exposures.length; j++) {
      const corr = i === j ? 1.0 : CRYPTO_INTRA_CORR;
      portVar +=
        exposures[i].signedWeight *
        exposures[j].signedWeight *
        exposures[i].dailySigmaPct *
        exposures[j].dailySigmaPct *
        corr;
    }
  }
  const estimatedPortfolioDailyVolPct = Number(Math.sqrt(Math.max(0, portVar)).toFixed(2));
  const correlatedVolScalar =
    estimatedPortfolioDailyVolPct > TARGET_DAILY_PORTFOLIO_VOL_PCT
      ? Number(Math.max(0.55, TARGET_DAILY_PORTFOLIO_VOL_PCT / estimatedPortfolioDailyVolPct).toFixed(3))
      : 1.0;

  const combinedRiskScalar = Number((drawdownThrottle * correlatedVolScalar).toFixed(3));
  const reason = circuitBreakerActive
    ? `[Circuit-Breaker Drawdown] DD=${dd.toFixed(1)}% >= 15% → nouvelles ouvertures suspendues (stops/sorties actifs).`
    : combinedRiskScalar < 0.98
    ? `Budget Risque Portefeuille : scalar=${combinedRiskScalar}× (DD=${dd.toFixed(1)}% → g=${drawdownThrottle}, vol corrélée=${estimatedPortfolioDailyVolPct}%/j → m=${correlatedVolScalar}).`
    : `Budget Risque Portefeuille sain (DD=${dd.toFixed(1)}%, vol corrélée=${estimatedPortfolioDailyVolPct}%/j, scalar 1.0×).`;

  return {
    drawdownPct: Number(dd.toFixed(2)),
    drawdownThrottle,
    correlatedVolScalar,
    combinedRiskScalar,
    circuitBreakerActive,
    estimatedPortfolioDailyVolPct,
    reason,
  };
}
