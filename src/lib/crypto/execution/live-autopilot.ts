import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { PAPER_MIN_ENTRY_USD, PAPER_TAKER_FEE_BPS, PAPER_DEFAULT_HALF_SPREAD_BPS } from "./paper-order-policy";
import { executePaperOrder, getPaperPortfolioProjection, PaperPortfolioProjection } from "./paper-engine";
import { entrySignalReason, entryRiskEnvelope } from "../quant/entry-risk-envelope";
import { realizedEntryReason } from "../quant/realized-entry-policy";
import { readClosedLifecycles, directionalLossPause } from "./trade-lifecycles";
import { selectDeepScanQuotes } from "./scan-selection";
import {
  analyzeIntradayCandidate,
  IntradayBreakoutSignal,
  LiveTickerQuote,
  refreshLiveBinanceQuotes,
} from "./binance-scanner";
import {
  compute30DayOperationalTracker,
  Operational30DayTracker,
  recordLiveEquitySnapshot,
} from "./tracker-30d";

export type { IntradayBreakoutSignal, LiveTickerQuote, Operational30DayTracker };
export { compute30DayOperationalTracker, recordLiveEquitySnapshot, refreshLiveBinanceQuotes };

export interface AutoPilotCycleResult {
  runAt: string;
  regime: "ATTACK_HIGH_DISPERSION" | "ATTACK_MODERATE" | "DEFENSIVE_CASH";
  dispersionPct: number;
  btcChange24hPct: number;
  actionsTaken: string[];
  ordersExecuted: number;
  stopsRaised: number;
  signals: IntradayBreakoutSignal[];
  portfolio: PaperPortfolioProjection;
  tracker30d: Operational30DayTracker;
}

/**
 * Facade (<= 195 lines): runs 1 complete LIVE Simulation Auto-Pilot scan & optional mechanical execution cycle.
 */
export async function runLiveAutoPilotCycle(
  db: Database.Database,
  options: { executeTrades?: boolean; maxOpenPositions?: number; preloadedQuotes?: LiveTickerQuote[]; impulses?: ReadonlyMap<string, number>; eligibleSymbols?: ReadonlySet<string> } = {}
): Promise<AutoPilotCycleResult> {
  const executeTrades = options.executeTrades ?? true;
  const maxOpenPositions = options.maxOpenPositions ?? 3;
  const now = new Date().toISOString();

  const quotes = options.preloadedQuotes?.length ? options.preloadedQuotes : await refreshLiveBinanceQuotes(db);
  const btcChg = quotes.find((q) => q.symbol === "BTC")?.change24hPct ?? 0;
  const chgs = quotes.map((q) => q.change24hPct);
  const meanChg = chgs.length ? chgs.reduce((a, b) => a + b, 0) / chgs.length : 0;
  const dispersionPct =
    chgs.length > 1 ? Math.sqrt(chgs.reduce((acc, c) => acc + Math.pow(c - meanChg, 2), 0) / chgs.length) : 0;

  const regime: AutoPilotCycleResult["regime"] =
    btcChg < -3.5 ? "DEFENSIVE_CASH" : dispersionPct >= 2.5 && btcChg >= -1.0 ? "ATTACK_HIGH_DISPERSION" : "ATTACK_MODERATE";

  const projBefore = getPaperPortfolioProjection(db);
  const heldKeys = new Set(projBefore.positions.map((p) => p.assetKey));
  const candidates = selectDeepScanQuotes(quotes, heldKeys, options.impulses ?? new Map(), Date.parse(now), options.eligibleSymbols);

  const rawSignals: IntradayBreakoutSignal[] = [];
  for (let i = 0; i < candidates.length; i += 8) {
    const settled = await Promise.allSettled(candidates.slice(i, i + 8).map(analyzeIntradayCandidate));
    for (const r of settled) if (r.status === "fulfilled") rawSignals.push(r.value);
  }
  const signals = rawSignals.sort((a, b) => Math.max(b.explosiveScore, b.shortScore) - Math.max(a.explosiveScore, a.shortScore));
  const sigByKey = new Map(signals.map((s) => [s.assetKey, s]));

  const actionsTaken: string[] = [];
  let ordersExecuted = 0;
  let stopsRaised = 0;

  for (const pos of projBefore.positions) {
    const sig = sigByKey.get(pos.assetKey);
    if(!sig||!Number.isFinite(sig.priceUsd)||sig.priceUsd<=0) continue;
    const livePrice = sig.priceUsd;
    const isShort = pos.direction === "SHORT";
    const currentStop = pos.stopLossUsd ?? 0;
    let activeStop = currentStop;

    if (!isShort) {
      const nextStop = sig?.chandelierStop4h ?? livePrice * 0.92;
      if (nextStop > currentStop * 1.002 && livePrice > nextStop) {
        activeStop = nextStop;
        if (executeTrades) {
          withCryptoTransaction(db, () => {
            db.prepare("UPDATE paper_positions SET stop_loss_usd = ?, updated_at = ? WHERE asset_key = ?").run(nextStop, now, pos.assetKey);
          });
          stopsRaised++;
          actionsTaken.push(`Trailing Stop LONG ${pos.symbol} remonté à ${nextStop.toPrecision(5)} $.`);
        }
      } else {
        activeStop = Math.max(currentStop, nextStop > livePrice ? currentStop : nextStop);
      }
    } else {
      const nextStop = sig?.chandelierShortStop4h ?? livePrice * 1.08;
      if ((currentStop === 0 || nextStop < currentStop * 0.998) && livePrice < nextStop) {
        activeStop = nextStop;
        if (executeTrades) {
          withCryptoTransaction(db, () => {
            db.prepare("UPDATE paper_positions SET stop_loss_usd = ?, updated_at = ? WHERE asset_key = ?").run(nextStop, now, pos.assetKey);
          });
          stopsRaised++;
          actionsTaken.push(`Trailing Stop SHORT ${pos.symbol} abaissé à ${nextStop.toPrecision(5)} $.`);
        }
      } else {
        activeStop = currentStop > 0 ? (nextStop < livePrice ? currentStop : Math.min(currentStop, nextStop)) : nextStop;
      }
    }

    const stopHit = activeStop > 0 && (isShort ? livePrice >= activeStop : livePrice <= activeStop);
    const crashExit = !isShort && regime === "DEFENSIVE_CASH" && pos.unrealizedPnlPct < -2;
    const squeezeExit = isShort && regime !== "DEFENSIVE_CASH" && pos.unrealizedPnlPct < -1.5;

    if (executeTrades && (stopHit || crashExit || squeezeExit)) {
      try {
        const res = executePaperOrder(db, {
          clientRequestId: `AUTOPILOT_${isShort ? "COVER" : "SELL"}_${pos.symbol}_${Date.now()}`,
          assetKey: pos.assetKey, symbol: pos.symbol, side: isShort ? "COVER" : "SELL", orderType: "MARKET",
          closeAll: true,
          currentPriceUsd: livePrice, regime, riskProfile: "CONVEXITY",
          rationale: stopHit
            ? `[Pilote Auto] Chandelier Stop 4h ${pos.direction} touché (${activeStop.toPrecision(5)} $).`
            : squeezeExit
            ? `[Pilote Auto] Protection anti-short-squeeze (${pos.unrealizedPnlPct.toFixed(2)} %).`
            : `[Pilote Auto] Protection cash : BTC ${btcChg.toFixed(1)} % en 24h.`,
        });
        ordersExecuted++;
        actionsTaken.push(res.message);
      } catch (err) {
        actionsTaken.push(`Échec clôture ${pos.symbol} : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  const projMid = getPaperPortfolioProjection(db);
  if (executeTrades && regime !== "DEFENSIVE_CASH" && projMid.positions.length < maxOpenPositions && !directionalLossPause(readClosedLifecycles(db),"LONG")) {
    const heldNow = new Set(projMid.positions.map((p) => p.assetKey));
    const buySignals = signals
      .filter((s) => (s.action === "BUY_BREAKOUT" || (regime === "ATTACK_HIGH_DISPERSION" && s.action === "HOLD_STRONG" && s.explosiveScore >= 65)) && !heldNow.has(s.assetKey))
      .slice(0, maxOpenPositions - projMid.positions.length);

    for (const sig of buySignals) {
      const liveProj = getPaperPortfolioProjection(db);
      const riskFrac = Math.max(0.03, (sig.priceUsd - sig.chandelierStop4h) / sig.priceUsd);
      const roundTripBaseCost = 2 * (PAPER_TAKER_FEE_BPS + PAPER_DEFAULT_HALF_SPREAD_BPS) / 10_000;
      if (entrySignalReason(sig,"LONG",btcChg) || realizedEntryReason({db,portfolio:liveProj,signal:sig,side:"LONG",closed:readClosedLifecycles(db)})) continue;
      const desired = Math.floor(Math.min(liveProj.cashUsd * 0.95, liveProj.totalEquityUsd * 0.20, (liveProj.totalEquityUsd * 0.012) / (riskFrac + roundTripBaseCost)) * 100) / 100;
      const notional = entryRiskEnvelope({portfolio:liveProj,signal:sig,side:"LONG",roundTripCostPct:roundTripBaseCost*100,requestedPct:20,admissibleUsd:desired,shadow:false,recentOpening:false}).notionalUsd;
      if (notional >= PAPER_MIN_ENTRY_USD) {
        try {
          const res = executePaperOrder(db, {
            clientRequestId: `AUTOPILOT_BUY_${sig.symbol}_${Date.now()}`, assetKey: sig.assetKey, symbol: sig.symbol,
            side: "BUY", orderType: "MARKET", notionalUsd: notional, currentPriceUsd: sig.priceUsd,
            advUsd: sig.quoteVolume24hUsd, dailyVol: sig.atr4hPct * 0.0155,
            stopLossUsd: sig.chandelierStop4h, regime, riskProfile: "CONVEXITY", rationale: `[Pilote Auto] ${sig.reason}`,
          });
          ordersExecuted++;
          actionsTaken.push(res.message);
        } catch (err) {
          actionsTaken.push(`Achat ${sig.symbol} bloqué par sécurité : ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  if (actionsTaken.length === 0) {
    actionsTaken.push(
      regime === "DEFENSIVE_CASH"
        ? `Marché défensif (BTC ${btcChg.toFixed(1)} %/24h) : capital protégé en cash.`
        : `Scan 1h/4h terminé (dispersion ${dispersionPct.toFixed(1)} %) : aucun nouveau signal de cassure propre.`
    );
  }

  const finalProj = getPaperPortfolioProjection(db, { persistHwm: executeTrades });
  if (executeTrades) {
    recordLiveEquitySnapshot(db, finalProj, regime);
    withCryptoTransaction(db, () => {
      db.prepare(
        `INSERT INTO paper_autopilot_logs (run_at, action_summary, regime, dispersion_pct, orders_executed, equity_after_usd)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(now, actionsTaken.join(" | ").slice(0, 500), regime, Number(dispersionPct.toFixed(2)), ordersExecuted, finalProj.totalEquityUsd);
    });
  }

  return {
    runAt: now, regime, dispersionPct: Number(dispersionPct.toFixed(2)), btcChange24hPct: Number(btcChg.toFixed(2)),
    actionsTaken, ordersExecuted, stopsRaised, signals, portfolio: finalProj,
    tracker30d: compute30DayOperationalTracker(db, finalProj),
  };
}
