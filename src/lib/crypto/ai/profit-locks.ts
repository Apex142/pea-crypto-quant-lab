import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { executePaperOrder, getPaperPortfolioProjection } from "../execution/paper-engine";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { estimateRealisticStopFill } from "../execution/execution-realism";

/**
 * Dynamic R-Unit Profit-Locking & Monotonic ATR Trailing Stops (LONG + SHORT).
 * Replaces fixed +12%/+25% thresholds with risk-unit (R) triggers so intraday +4%..+9% winners
 * are protected immediately at cost-covered breakeven (+1R) and ratcheted via ATR trailing (+1.8R / +3R).
 * Invariant: stops are STRICTLY MONOTONIC (they NEVER loosen to increase risk).
 */
export function applyMechanicalProfitLocks(params: {
  db: Database.Database;
  now: string;
  regime: string;
  sigBySym: ReadonlyMap<string, Pick<IntradayBreakoutSignal,"priceUsd"|"quoteVolume24hUsd"> & Partial<IntradayBreakoutSignal>>;
  quoteOnly?: boolean;
}): { actionsExecuted: string[]; ordersExecuted: number } {
  const { db, now, regime, sigBySym, quoteOnly=false } = params;
  const actionsExecuted: string[] = [];
  let ordersExecuted = 0;
  const proj = getPaperPortfolioProjection(db);

  for (const pos of proj.positions) {
    const sig = sigBySym.get(pos.symbol.toUpperCase());
    if (!sig || !Number.isFinite(sig.priceUsd) || sig.priceUsd <= 0) continue;
    const liveP = sig.priceUsd;
    const entry = pos.avgEntryPriceUsd;
    if (entry <= 0 || liveP <= 0) continue;

    const isShort = pos.direction === "SHORT";
    const atrFrac = Math.max(0.015, (sig?.atr4hPct ?? 3.0) / 100);
    const atrAbs = liveP * atrFrac;
    let lockedStop = pos.stopLossUsd ?? 0;

    // Immutable Initial R-Unit: read from opening order's initial stop (never shrinks when stop ratchets to breakeven!)
    const openOrd = db
      .prepare(
        `SELECT stop_loss_usd FROM paper_orders
         WHERE asset_key = ? AND side IN ('BUY', 'SHORT') AND status = 'FILLED' AND stop_loss_usd IS NOT NULL
         ORDER BY id DESC LIMIT 1`
      )
      .get(pos.assetKey) as { stop_loss_usd: number } | undefined;
    const fallbackDist = Math.max(entry * 0.025, entry * atrFrac * 1.4);
    const initialStop = openOrd?.stop_loss_usd ?? (lockedStop > 0 ? lockedStop : 0);
    const stopDist = initialStop > 0 ? Math.abs(entry - initialStop) : fallbackDist;
    const unitR = Math.max(entry * 0.022, Math.min(entry * 0.12, stopDist > entry * 0.01 ? stopDist : fallbackDist));
    const profitAbs = isShort ? entry - liveP : liveP - entry;
    const rMultiple = profitAbs / unitR;

    const updateMonotonicStop = (candidate: number, note: string) => {
      const clean = Number(candidate.toPrecision(6));
      const improved = isShort ? lockedStop === 0 || clean < lockedStop : clean > lockedStop;
      if (!improved || clean <= 0) return;
      lockedStop = clean;
      withCryptoTransaction(db, () => {
        db.prepare("UPDATE paper_positions SET stop_loss_usd = ?, updated_at = ? WHERE asset_key = ?").run(
          lockedStop,
          now,
          pos.assetKey
        );
      });
      actionsExecuted.push(note);
    };

    if (quoteOnly || sig.hasCompleteHistory===false || !Number.isFinite(sig.atr4hPct)) {
      // Keep structural initial stop intact until +2.0R so runners survive normal retests.
      if (initialStop>0 && rMultiple>=2.0) {
        const be=entry*(isShort?0.995:1.005);
        if(isShort?liveP<be:liveP>be) updateMonotonicStop(be,`[Sentinel breakeven +2R] ${pos.symbol} stop ${be.toPrecision(5)} $.`);
      }
    } else if (!isShort) {
      if (rMultiple >= 4.0) {
        const trail = Math.max(entry + 2.4 * unitR, liveP - 1.8 * atrAbs);
        updateMonotonicStop(trail, `[Runner LONG +${rMultiple.toFixed(1)}R] Stop ${pos.symbol} verrouillé (+2.4R / 1.8×ATR) à ${trail.toPrecision(5)} $.`);
      } else if (rMultiple >= 2.0) {
        const trail = Math.max(entry * 1.005, liveP - 2.6 * atrAbs);
        updateMonotonicStop(trail, `[Trailing LONG +${rMultiple.toFixed(1)}R] Stop ${pos.symbol} relevé (breakeven / 2.6×ATR) à ${trail.toPrecision(5)} $.`);
      }
    } else {
      if (rMultiple >= 4.0) {
        const trail = Math.min(entry - 2.4 * unitR, liveP + 1.8 * atrAbs);
        updateMonotonicStop(trail, `[Runner SHORT +${rMultiple.toFixed(1)}R] Stop ${pos.symbol} verrouillé (+2.4R / 1.8×ATR) à ${trail.toPrecision(5)} $.`);
      } else if (rMultiple >= 2.0) {
        const trail = Math.min(entry * 0.995, liveP + 2.6 * atrAbs);
        updateMonotonicStop(trail, `[Trailing SHORT +${rMultiple.toFixed(1)}R] Stop ${pos.symbol} abaissé (breakeven / 2.6×ATR) à ${trail.toPrecision(5)} $.`);
      }
    }

    const stopBreached = lockedStop > 0 && (isShort ? liveP >= lockedStop : liveP <= lockedStop);
    const defensiveBearCut =
      !quoteOnly && sig.hasCompleteHistory!==false && !isShort &&
      regime === "DEFENSIVE_CASH" &&
      ((pos.unrealizedPnlPct <= -2.2 && Boolean(sig && !sig.aboveEma50_4h && !sig.aboveVwap15m)) ||
        (!sig && pos.unrealizedPnlPct <= -3.5));

    if (stopBreached || defensiveBearCut) {
      const fill = estimateRealisticStopFill({
        side: isShort ? "COVER" : "SELL",
        decisionMidUsd: liveP,
        stopPriceUsd: stopBreached ? lockedStop : liveP,
        quoteVolume24hUsd: sig?.quoteVolume24hUsd ?? 100_000_000,
      });
      const bucket5m = Math.floor(Date.now() / 300_000);
      try {
        const res = executePaperOrder(db, {
          clientRequestId: `AI_MECH_${stopBreached ? "STOP" : "BEAR"}_${pos.symbol}_${bucket5m}`,
          assetKey: pos.assetKey,
          symbol: pos.symbol,
          side: isShort ? "COVER" : "SELL",
          orderType: "MARKET",
          closeAll: true,
          currentPriceUsd: liveP,
          precomputedStopSlippageBps: fill.implementationShortfallBps,
          regime,
          riskProfile: "CONVEXITY",
          rationale: stopBreached
            ? `[Protection R-Unit${fill.gapThroughStopApplied ? " • GAP" : ""}] Stop monotone ${pos.direction} (${lockedStop} $, IS=${fill.implementationShortfallBps} bps).`
            : `[Bouclier Bear DEFENSIVE_CASH] Coupe LONG ${pos.symbol} (${pos.unrealizedPnlPct.toFixed(1)} %, sous EMA50 4h & VWAP 15m) pour stopper l'hémorragie.`,
        });
        ordersExecuted++;
        actionsExecuted.push(res.message);
      } catch (err) {
        actionsExecuted.push(`[ALERTE CRITIQUE] Échec clôture mécanique ${pos.symbol} : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { actionsExecuted, ordersExecuted };
}
