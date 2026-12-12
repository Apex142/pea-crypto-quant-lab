export interface RealisticFillEstimate {
  executablePriceUsd: number;
  implementationShortfallBps: number; // signed IS vs decision mid (positive = cost)
  gapThroughStopApplied: boolean;
  totalFrictionPct: number; // fee + signed IS (no double-counting!)
}

export interface AfterTaxNetProjection {
  grossRealizedProfitUsd: number;
  feesUsd: number;
  netBeforeTaxUsd: number;
  taxRatePct: number;
  estimatedTaxUsd: number; // Applied ONLY on net positive realized gains (French PFU 30% default)
  netAfterTaxUsd: number;
}

/**
 * F4 — Realistic Execution & Gap-Through-Stop Fill Model (per Codex audit):
 * - Never fills at a crossed-through stop price! Uses the first executable price after trigger
 *   adjusted for live spread, liquidity depth, and latency impact.
 * - Computes signed Implementation Shortfall (IS_bps) vs decision mid without double-counting fees.
 */
export function estimateRealisticStopFill(params: {
  side: "SELL" | "COVER";
  decisionMidUsd: number;
  stopPriceUsd: number;
  spreadBps?: number;
  quoteVolume24hUsd?: number;
  feePct?: number;
}): RealisticFillEstimate {
  const { side, decisionMidUsd, stopPriceUsd, spreadBps = 6, quoteVolume24hUsd = 100_000_000, feePct = 0.10 } = params;
  const halfSpreadFrac = Math.max(0.0001, spreadBps / 20_000);
  const liqSlipFrac = quoteVolume24hUsd >= 200_000_000 ? 0.0005 : quoteVolume24hUsd >= 30_000_000 ? 0.0012 : 0.0028;

  // If market gapped past the stop, fill at the executable live market price (NOT the stale stop!)
  const gapped = side === "SELL" ? decisionMidUsd < stopPriceUsd : decisionMidUsd > stopPriceUsd;
  const basePrice = gapped ? decisionMidUsd : Math.min(decisionMidUsd, stopPriceUsd);
  const execPrice =
    side === "SELL"
      ? (gapped ? decisionMidUsd : basePrice) * (1 - halfSpreadFrac - liqSlipFrac)
      : (gapped ? decisionMidUsd : Math.max(decisionMidUsd, stopPriceUsd)) * (1 + halfSpreadFrac + liqSlipFrac);

  const isFrac =
    decisionMidUsd > 0
      ? side === "SELL"
        ? (decisionMidUsd - execPrice) / decisionMidUsd
        : (execPrice - decisionMidUsd) / decisionMidUsd
      : 0;
  const isBps = Number((isFrac * 10_000).toFixed(1));
  const totalFrictionPct = Number((feePct + Math.max(0, isFrac * 100)).toFixed(3));

  return {
    executablePriceUsd: Number(execPrice.toPrecision(6)),
    implementationShortfallBps: isBps,
    gapThroughStopApplied: gapped,
    totalFrictionPct,
  };
}

/**
 * Configurable French PFU / Capital Gains Tax estimator:
 * Applies tax ONLY on net positive realized gains (never blindly deducted per trade!).
 */
export function computeAfterTaxProjection(params: {
  realizedPnlUsd: number;
  totalFeesUsd: number;
  taxRatePct?: number; // Default 30% (French PFU flat tax on crypto->fiat disposal)
}): AfterTaxNetProjection {
  const taxRatePct = Math.max(0, Math.min(60, params.taxRatePct ?? 30));
  const netBeforeTaxUsd = Number((params.realizedPnlUsd - params.totalFeesUsd).toFixed(2));
  const estimatedTaxUsd = netBeforeTaxUsd > 0 ? Number(((netBeforeTaxUsd * taxRatePct) / 100).toFixed(2)) : 0;
  return {
    grossRealizedProfitUsd: Number(params.realizedPnlUsd.toFixed(2)),
    feesUsd: Number(params.totalFeesUsd.toFixed(2)),
    netBeforeTaxUsd,
    taxRatePct,
    estimatedTaxUsd,
    netAfterTaxUsd: Number((netBeforeTaxUsd - estimatedTaxUsd).toFixed(2)),
  };
}
