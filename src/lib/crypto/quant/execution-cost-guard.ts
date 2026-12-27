import { OrderBookMicro } from "../ai/brains/types";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { PAPER_DEFAULT_HALF_SPREAD_BPS, PAPER_TAKER_FEE_BPS } from "../execution/paper-order-policy";

export interface PreTradeCostAssessment {
  allowed: boolean;
  estimatedRoundTripCostPct: number;
  spreadPct: number;
  impactPct: number;
  fundingCarryPct: number;
  minRequiredGrossPct: number;
  reason?: string;
}

const MAX_ALLOWED_SPREAD_PCT = 0.35; // 35 bps max bid-ask spread before rejecting illiquid fills

/**
 * Execution-Aware Pre-Trade Cost & Edge Filter (Codex Priority #2):
 * Computes real coin-specific round-trip friction C_RT = fees + live bid-ask spread +
 * volatility/liquidity impact + directional funding carry, and rejects illiquid spreads
 * or negative cost-stressed expectancy trades.
 */
export function assessPreTradeExecutionCost(params: {
  signal: IntradayBreakoutSignal;
  side: "LONG" | "SHORT";
  orderBook?: OrderBookMicro;
  fundingPct?: number; // e.g. 0.01 = +0.01% per 8h
  mlActive: boolean;
  expectedRawReturnPct: number;
  takerFeeBps?: number;
  allowShort?: boolean;
}): PreTradeCostAssessment {
  const { signal, side, orderBook, fundingPct = 0, mlActive, expectedRawReturnPct, takerFeeBps = PAPER_TAKER_FEE_BPS, allowShort = true } = params;
  const feeRoundTripPct = (2 * takerFeeBps) / 100;

  const spreadPct = orderBook && Number.isFinite(orderBook.spreadBps) && orderBook.spreadBps >= 0
    ? Math.max(0.01, orderBook.spreadBps / 100) : 2 * PAPER_DEFAULT_HALF_SPREAD_BPS / 100;
  if (spreadPct > MAX_ALLOWED_SPREAD_PCT) {
    return {
      allowed: false,
      estimatedRoundTripCostPct: Number((feeRoundTripPct + spreadPct).toFixed(3)),
      spreadPct: Number(spreadPct.toFixed(3)),
      impactPct: 0,
      fundingCarryPct: 0,
      minRequiredGrossPct: 0,
      reason: `[Filtre Exécution] Spread Binance trop large sur ${signal.symbol} (${spreadPct.toFixed(2)}% > ${MAX_ALLOWED_SPREAD_PCT}%).`,
    };
  }

  // Volatility & liquidity impact proxy (higher for volatile low-volume alts, tiny for BTC/ETH/SOL)
  const liqFactor = signal.quoteVolume24hUsd >= 200_000_000 ? 0.02 : signal.quoteVolume24hUsd >= 30_000_000 ? 0.06 : 0.14;
  const volFactor = Math.min(0.20, Math.max(0.02, signal.atr4hPct * 0.015));
  const impactPct = Number((liqFactor + volFactor).toFixed(3));

  // Spot-only venues have zero funding carry; margin/perp shorts include directional funding carry.
  const signedFunding = !allowShort ? 0 : side === "LONG" ? Math.max(0, fundingPct) * 1.5 : Math.max(0, -fundingPct) * 1.5;
  const fundingCarryPct = Number(Math.min(0.30, signedFunding).toFixed(3));

  const estimatedRoundTripCostPct = Number(
    (feeRoundTripPct + spreadPct + impactPct + fundingCarryPct).toFixed(3)
  );
  // Stressed cost multiplier (1.5x C_RT): requires genuine gross edge above stressed execution friction
  const minRequiredGrossPct = Number((estimatedRoundTripCostPct * 1.5).toFixed(3));
  const signedExpectedGross = side === "SHORT" ? -expectedRawReturnPct : expectedRawReturnPct;

  if (mlActive && (!Number.isFinite(signedExpectedGross) || signedExpectedGross < minRequiredGrossPct)) {
    return {
      allowed: false,
      estimatedRoundTripCostPct,
      spreadPct: Number(spreadPct.toFixed(3)),
      impactPct,
      fundingCarryPct,
      minRequiredGrossPct,
      reason: `[Filtre Coût Exécution] Rendement brut estimé ${signedExpectedGross.toFixed(2)} %, minimum ${minRequiredGrossPct.toFixed(2)} % après marge sur les coûts.`,
    };
  }

  return {
    allowed: true,
    estimatedRoundTripCostPct,
    spreadPct: Number(spreadPct.toFixed(3)),
    impactPct,
    fundingCarryPct,
    minRequiredGrossPct,
  };
}
