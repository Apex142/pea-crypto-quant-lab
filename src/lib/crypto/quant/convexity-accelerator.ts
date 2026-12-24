import Database from "better-sqlite3";
import { executePaperOrder, getPaperPortfolioProjection } from "../execution/paper-engine";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { MlFeatureVector, OnlineMlModelSummary } from "./online-ml";
import { PAPER_MIN_ENTRY_USD } from "../execution/paper-order-policy";

/**
 * Convexity Accelerator (Turtle / Renaissance Asymmetric Payoff Engine):
 * 1) Combined-Tranche Breakeven Pyramiding: adds +12% equity onto PROVEN winners (>= +1.6R) ONLY IF
 *    the combined post-add weighted-average cost-covered breakeven stop still leaves >= 1.0x ATR breathing room,
 *    and immediately ratchets the common stop to the combined breakeven!
 * 2) Dead-Money Rotation: when all 3 slots are full and one position is stagnant (>= 6h, P&L in [-1.2%, +1.0%]),
 *    rotates out if a Tier-1 A+ Breakout Leader (score >= 68, RVOL >= 1.8, relStrength >= +2%, ML E[r] >= +0.8%) is waiting.
 */
export function runConvexityAccelerator(params: {
  db: Database.Database;
  regime: string;
  btcChange24hPct: number;
  rankedSignals: IntradayBreakoutSignal[];
  sigBySym: Map<string, IntradayBreakoutSignal>;
  mlModel: OnlineMlModelSummary;
  getFeatures: (sig: IntradayBreakoutSignal) => MlFeatureVector;
}): { actionsExecuted: string[]; ordersExecuted: number } {
  const { db, regime, btcChange24hPct, rankedSignals, sigBySym, mlModel, getFeatures } = params;
  const actionsExecuted: string[] = [];
  let ordersExecuted = 0;

  if (mlModel.promotionStatus !== "ACTIVE" || mlModel.drift?.status === "DRIFT_ALERT" || regime === "DEFENSIVE_CASH" || getPaperPortfolioProjection(db).drawdownFromInitialPct <= -6) {
    return { actionsExecuted, ordersExecuted };
  }

  // 1) Combined-Tranche Risk-Bounded Winner Pyramiding
  const ninetyMinAgo = new Date(Date.now() - 90 * 60_000).toISOString();
  const proj = getPaperPortfolioProjection(db);
  for (const pos of proj.positions) {
    const sig = sigBySym.get(pos.symbol.toUpperCase());
    if (!sig || pos.avgEntryPriceUsd <= 0 || pos.weightPct >= 36) continue;
    const isShort = pos.direction === "SHORT";
    const stop = pos.stopLossUsd ?? 0;
    const breakevenLocked = isShort
      ? stop > 0 && stop <= pos.avgEntryPriceUsd
      : stop >= pos.avgEntryPriceUsd;
    if (!breakevenLocked) continue;

    const atrPct = Math.max(2.0, sig.atr4hPct);
    const unitRPct = Math.max(2.5, atrPct * 1.4);
    const rMult = pos.unrealizedPnlPct / unitRPct;
    if (rMult < 1.6) continue;

    const trendAlive = isShort
      ? !sig.aboveEma50_4h && !sig.aboveVwap15m && sig.rvol1h >= 1.15 && btcChange24hPct <= -1.0
      : sig.aboveEma50_4h && sig.aboveVwap15m && sig.rvol1h >= 1.15;
    if (!trendAlive) continue;

    const recentPyr = db
      .prepare("SELECT id FROM paper_orders WHERE symbol = ? AND created_at > ? LIMIT 1")
      .get(pos.symbol, ninetyMinAgo);
    if (recentPyr) continue;

    const liveProj = getPaperPortfolioProjection(db);
    const maxAddWeight = Math.max(0, 0.44 - pos.weightPct / 100);
    const addUsd = Math.floor(Math.min(liveProj.cashUsd * 0.9, liveProj.totalEquityUsd * Math.min(0.12, maxAddWeight)) * 100) / 100;
    if (addUsd < PAPER_MIN_ENTRY_USD) continue;

    // Exact combined-tranche weighted average entry + cost-covered common breakeven stop!
    const addQty = addUsd / sig.priceUsd;
    const newQty = pos.qty + addQty;
    if (newQty <= 0) continue;
    const combinedAvgEntry = (pos.qty * pos.avgEntryPriceUsd + addQty * sig.priceUsd) / newQty;
    const combinedBreakevenStop = Number((isShort ? combinedAvgEntry * 0.996 : combinedAvgEntry * 1.004).toPrecision(6));
    const atrAbs = sig.priceUsd * (atrPct / 100);
    const breathingRoomOk = isShort
      ? combinedBreakevenStop >= sig.priceUsd + 0.9 * atrAbs
      : combinedBreakevenStop <= sig.priceUsd - 0.9 * atrAbs;
    if (!breathingRoomOk) continue;

    const commonStop = isShort
      ? Math.min(stop, combinedBreakevenStop)
      : Math.max(stop, combinedBreakevenStop);

    try {
      const res = executePaperOrder(db, {
        clientRequestId: `CONVEX_PYRAMID_${pos.symbol}_${Date.now()}`,
        assetKey: pos.assetKey,
        symbol: pos.symbol,
        side: isShort ? "SHORT" : "BUY",
        orderType: "MARKET",
        notionalUsd: addUsd,
        currentPriceUsd: sig.priceUsd,
        stopLossUsd: commonStop,
        regime,
        riskProfile: "CONVEXITY",
        rationale: `[Pyramiding Convexe +${rMult.toFixed(1)}R] Renforcement +${addUsd} $, stop commun combiné verrouillé à ${commonStop} $.`,
      });
      ordersExecuted++;
      actionsExecuted.push(res.message);
    } catch {
      // ignore
    }
  }

  // 2) Opportunity-Cost Dead-Money Rotation (only when all 3 slots are full & an A+ leader is waiting)
  const projAfter = getPaperPortfolioProjection(db);
  if (mlModel.promotionStatus === "ACTIVE" && projAfter.positions.length >= 3) {
    const heldSyms = new Set(projAfter.positions.map((p) => p.symbol.toUpperCase()));
    const aPlusLeader = rankedSignals.find((s) => {
      if (heldSyms.has(s.symbol.toUpperCase())) return false;
      const relBtc = s.change24hPct - btcChange24hPct;
      if (s.action !== "BUY_BREAKOUT" || s.explosiveScore < 68 || s.rvol1h < 1.8 || relBtc < 2.0) return false;
      const exp = mlModel.predictExpectedReturn(getFeatures(s), "LONG");
      return exp.expectedNetReturnPct >= 0.8;
    });

    if (aPlusLeader) {
      const sixHoursAgo = new Date(Date.now() - 6 * 3600_000).toISOString();
      for (const pos of projAfter.positions) {
        if (pos.unrealizedPnlPct < -1.2 || pos.unrealizedPnlPct > 1.0) continue;
        const openOrder = db
          .prepare("SELECT MAX(created_at) AS last_at FROM paper_orders WHERE symbol = ? AND status = 'FILLED'")
          .get(pos.symbol) as { last_at: string | null } | undefined;
        if (!openOrder?.last_at || openOrder.last_at > sixHoursAgo) continue;

        const sig = sigBySym.get(pos.symbol.toUpperCase());
        if (sig?.action === "BUY_BREAKOUT" || sig?.action === "HOLD_STRONG") continue;

        try {
          const res = executePaperOrder(db, {
            clientRequestId: `CONVEX_ROTATE_${pos.symbol}_${Date.now()}`,
            assetKey: pos.assetKey,
            symbol: pos.symbol,
            side: pos.direction === "SHORT" ? "COVER" : "SELL",
            orderType: "MARKET",
            closeAll: true,
            currentPriceUsd: sig?.priceUsd ?? pos.lastPriceUsd,
            regime,
            riskProfile: "CONVEXITY",
            rationale: `[Rotation Coût d'Opportunité] Libération slot stagnant ${pos.symbol} (${pos.unrealizedPnlPct.toFixed(1)} % >6h) pour leader A+ ${aPlusLeader.symbol}.`,
          });
          ordersExecuted++;
          actionsExecuted.push(res.message);
          break;
        } catch {
          // ignore
        }
      }
    }
  }

  return { actionsExecuted, ordersExecuted };
}
