import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { executePaperOrder, getPaperPortfolioProjection } from "../execution/paper-engine";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";

/**
 * Mechanical Profit-Locking Ratchet & Stop-Breach Protection (LONG + SHORT).
 * Single Responsibility: protects open positions before AI decisions run.
 */
export function applyMechanicalProfitLocks(params: {
  db: Database.Database;
  now: string;
  regime: string;
  sigBySym: Map<string, IntradayBreakoutSignal>;
}): { actionsExecuted: string[]; ordersExecuted: number } {
  const { db, now, regime, sigBySym } = params;
  const actionsExecuted: string[] = [];
  let ordersExecuted = 0;
  const proj = getPaperPortfolioProjection(db);

  for (const pos of proj.positions) {
    const sig = sigBySym.get(pos.symbol.toUpperCase());
    const liveP = sig?.priceUsd ?? pos.lastPriceUsd;
    const isShort = pos.direction === "SHORT";
    const gainPct =
      pos.avgEntryPriceUsd > 0
        ? isShort
          ? ((pos.avgEntryPriceUsd - liveP) / pos.avgEntryPriceUsd) * 100
          : ((liveP - pos.avgEntryPriceUsd) / pos.avgEntryPriceUsd) * 100
        : 0;

    let lockedStop = pos.stopLossUsd ?? 0;
    const updateStop = (val: number, note: string) => {
      lockedStop = Number(val.toPrecision(6));
      withCryptoTransaction(db, () => {
        db.prepare("UPDATE paper_positions SET stop_loss_usd = ?, updated_at = ? WHERE asset_key = ?").run(
          lockedStop,
          now,
          pos.assetKey
        );
      });
      actionsExecuted.push(note);
    };

    if (!isShort) {
      if (gainPct >= 25 && pos.avgEntryPriceUsd * 1.15 > lockedStop) {
        updateStop(pos.avgEntryPriceUsd * 1.15, `[Profit-Lock LONG +25%] Stop ${pos.symbol} verrouillé à +15 %.`);
      } else if (gainPct >= 12 && pos.avgEntryPriceUsd * 1.01 > lockedStop) {
        updateStop(pos.avgEntryPriceUsd * 1.01, `[Breakeven LONG +12%] Stop ${pos.symbol} remonté au breakeven.`);
      }
    } else {
      if (gainPct >= 20 && (lockedStop === 0 || pos.avgEntryPriceUsd * 0.88 < lockedStop)) {
        updateStop(pos.avgEntryPriceUsd * 0.88, `[Profit-Lock SHORT +20%] Stop ${pos.symbol} verrouillé à +12 %.`);
      } else if (gainPct >= 10 && (lockedStop === 0 || pos.avgEntryPriceUsd * 0.99 < lockedStop)) {
        updateStop(pos.avgEntryPriceUsd * 0.99, `[Breakeven SHORT +10%] Stop ${pos.symbol} abaissé au breakeven.`);
      }
    }

    const stopBreached = lockedStop > 0 && (isShort ? liveP >= lockedStop : liveP <= lockedStop);
    if (stopBreached) {
      try {
        const res = executePaperOrder(db, {
          clientRequestId: `AI_MECH_STOP_${pos.symbol}_${Date.now()}`,
          assetKey: pos.assetKey,
          symbol: pos.symbol,
          side: isShort ? "COVER" : "SELL",
          orderType: "MARKET",
          notionalUsd: Math.max(10, pos.marketValueUsd * 1.15),
          currentPriceUsd: liveP,
          regime,
          riskProfile: "CONVEXITY",
          rationale: `[Protection Mécanique] Stop Suiveur 4h ${pos.direction} touché (${lockedStop} $).`,
        });
        ordersExecuted++;
        actionsExecuted.push(res.message);
      } catch {
        // ignore transient execution error on closed position
      }
    }
  }
  return { actionsExecuted, ordersExecuted };
}
