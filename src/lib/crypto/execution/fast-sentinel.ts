import Database from "better-sqlite3";
import { getPaperPortfolioProjection } from "./paper-engine";
import { refreshLiveBinanceQuotes } from "./binance-scanner";
import { applyMechanicalProfitLocks } from "../ai/profit-locks";
import { assessBlackSwanShock } from "../news/shock-detector";

export interface FastSentinelReport {
  mode: "sentinel";
  checkedAt: string;
  quotesRefreshed: number;
  openPositions: number;
  ordersExecuted: number;
  actionsExecuted: string[];
  shockSeverity: string;
  shockDetail: string;
  needsPersist: boolean;
}

/**
 * F5 — Ultra-Fast Lightweight Sentinel (< 2s, ZERO LLM quota):
 * Closes the blind spot between 15-minute AI cycles!
 * Can be pinged every 1-5 minutes via `/api/crypto/cron?mode=sentinel` to:
 * 1) Refresh all 32 live Binance spot prices
 * 2) Immediately ratchet R-Unit breakeven/ATR trailing stops & execute breached stops with realistic gap fills
 * 3) Scan fresh Black-Swan headlines for sudden structural shocks
 * Persists to Neon ONLY when a stop was raised or an order executed (zero wasted Neon writes!).
 */
export async function runFastSentinelCheck(db: Database.Database): Promise<FastSentinelReport> {
  const now = new Date().toISOString();
  const projBefore = getPaperPortfolioProjection(db);
  const quotes = await refreshLiveBinanceQuotes(db);

  const sigBySym = new Map(
    quotes.map((q) => [
      q.symbol.toUpperCase(),
      {
        assetKey: q.assetKey,
        symbol: q.symbol,
        binanceSymbol: q.binanceSymbol,
        priceUsd: q.priceUsd,
        change24hPct: q.change24hPct,
        quoteVolume24hUsd: q.quoteVolume24hUsd,
        rvol1h: 1,
        rsi15m: 50,
        aboveVwap15m: q.change24hPct >= 0,
        atr4hPct: Math.max(2.0, q.range24hPct * 0.45),
        aboveEma50_4h: q.change24hPct >= 0,
        breakout4h: false,
        breakdown4h: false,
        chandelierStop4h: q.priceUsd * 0.94,
        chandelierShortStop4h: q.priceUsd * 1.06,
        explosiveScore: 50,
        shortScore: 50,
        action: "WATCH" as const,
        reason: "Fast Sentinel check",
      },
    ])
  );

  const lockRes = applyMechanicalProfitLocks({ db, now, regime: "SENTINEL", sigBySym });
  const shock = assessBlackSwanShock({
    db,
    heldSymbols: projBefore.positions.map((p) => p.symbol),
  });

  const actions = [...lockRes.actionsExecuted];
  if (shock.severity !== "NONE") actions.push(shock.detail);

  return {
    mode: "sentinel",
    checkedAt: now,
    quotesRefreshed: quotes.length,
    openPositions: getPaperPortfolioProjection(db).positions.length,
    ordersExecuted: lockRes.ordersExecuted,
    actionsExecuted: actions,
    shockSeverity: shock.severity,
    shockDetail: shock.detail,
    needsPersist: lockRes.actionsExecuted.length > 0 || lockRes.ordersExecuted > 0,
  };
}
