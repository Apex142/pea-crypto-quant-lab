import Database from "better-sqlite3";
import { executePaperOrder, getPaperPortfolioProjection } from "../execution/paper-engine";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { MlFeatureVector, OnlineMlModelSummary } from "../quant/online-ml";
import { checkSectorDiversification, passesTurnoverHysteresis } from "../quant/portfolio-optimizer";
import { recordShadowBlockedExperience } from "../quant/ml/counterfactual-tracker";
import { AutonomousDecisionOutput, OrderBookMicro } from "./brains/types";

export { applyMechanicalProfitLocks } from "./profit-locks";

/**
 * Chain of Responsibility Risk Guards (Gemini, Codex, AND Quant):
 * - Exits (SELL/COVER) bypass cooldown
 * - Openings pass Cooldown -> Slot -> Sector Diversification -> Trend -> Anti-Squeeze/Bandit/ML E[r] Vetoes -> Hysteresis -> Quarter-Kelly
 * - Every blocked trade is logged as a zero-risk Shadow Counterfactual so Bandit & ML keep learning for free!
 */
export function executeValidatedDecisions(params: {
  db: Database.Database;
  aiOut: AutonomousDecisionOutput;
  brainUsed: string;
  sigBySym: Map<string, IntradayBreakoutSignal>;
  orderBooks: Map<string, OrderBookMicro>;
  mlModel: OnlineMlModelSummary;
  currentFearGreed: number;
  btcChange24hPct?: number;
  getFeatures: (sig: IntradayBreakoutSignal) => MlFeatureVector;
}): { actionsExecuted: string[]; ordersExecuted: number } {
  const { db, aiOut, brainUsed, sigBySym, orderBooks, mlModel, currentFearGreed, getFeatures } = params;
  const btcChg = params.btcChange24hPct ?? 0;
  const actionsExecuted: string[] = [];
  let ordersExecuted = 0;
  const fifteenMinAgo = new Date(Date.now() - 15 * 60_000).toISOString();
  const shortArm = mlModel.bandit?.arms.find((a) => a.arm === "BREAKDOWN_SHORT");
  const shortBanditBleeding = Boolean(
    shortArm && shortArm.pulls >= 6 && shortArm.discountedWinRatePct < 30 && shortArm.avgNetReturnPct <= -0.7
  );

  for (const dec of aiOut.decisions) {
    const sym = dec.symbol.toUpperCase();
    if (dec.action === "HOLD") continue;

    const liveProj = getPaperPortfolioProjection(db);
    const sig = sigBySym.get(sym);

    if (dec.action === "SELL" || dec.action === "COVER") {
      const pos = liveProj.positions.find((p) => p.symbol.toUpperCase() === sym);
      if (!pos) continue;
      const liveP = sig?.priceUsd ?? pos.lastPriceUsd;
      try {
        const res = executePaperOrder(db, {
          clientRequestId: `AI_CLOSE_${sym}_${Date.now()}`,
          assetKey: pos.assetKey,
          symbol: pos.symbol,
          side: pos.direction === "SHORT" ? "COVER" : "SELL",
          orderType: "MARKET",
          notionalUsd: Math.max(10, pos.marketValueUsd * 1.15),
          currentPriceUsd: liveP,
          regime: aiOut.regime_assessment,
          riskProfile: "CONVEXITY",
          rationale: `[IA ${brainUsed}] ${dec.quant_reason} | Actu: ${dec.news_factor}`.slice(0, 480),
        });
        ordersExecuted++;
        actionsExecuted.push(res.message);
      } catch (err) {
        actionsExecuted.push(`Clôture ${sym} refusée : ${err instanceof Error ? err.message : String(err)}`);
      }
      continue;
    }

    const recentOrd = db
      .prepare("SELECT id FROM paper_orders WHERE symbol = ? AND created_at > ? LIMIT 1")
      .get(sym, fifteenMinAgo);
    if (recentOrd) {
      actionsExecuted.push(`[Cooldown 15m] ${dec.action} ${sym} ignoré pour éviter le sur-trading.`);
      continue;
    }
    if (liveProj.positions.length >= 3 || liveProj.positions.some((p) => p.symbol.toUpperCase() === sym)) continue;

    const secCheck = checkSectorDiversification(liveProj.positions, sym, 2);
    if (!secCheck.allowed) {
      actionsExecuted.push(secCheck.reason!);
      continue;
    }

    const logBlock = (side: "LONG" | "SHORT", feat: MlFeatureVector, reason: string) => {
      actionsExecuted.push(reason);
      if (sig) {
        recordShadowBlockedExperience(db, {
          assetKey: sig.assetKey, symbol: sig.symbol, blockedSide: side, brainUsed,
          entryPriceUsd: sig.priceUsd, features: feat, predictedProb: mlModel.predictWinProb(feat, side), guardReason: reason,
        });
      }
    };

    if (dec.action === "SHORT") {
      if (!sig || sig.aboveEma50_4h) {
        actionsExecuted.push(`[Garde-Fou Quant] SHORT ${sym} bloqué (au-dessus EMA50 4h ou hors scanner).`);
        continue;
      }
      const feat = getFeatures(sig);
      if ((currentFearGreed <= 15 && btcChg >= 2.0) || btcChg >= 3.5) {
        logBlock("SHORT", feat, `[Garde Anti-Squeeze] SHORT ${sym} bloqué (BTC +${btcChg.toFixed(1)} %, F&G ${currentFearGreed}/100).`);
        continue;
      }
      if (shortBanditBleeding && !sig.breakdown4h) {
        logBlock("SHORT", feat, `[Garde Bandit UCB1] SHORT faible ${sym} bloqué (BREAKDOWN_SHORT ${shortArm?.discountedWinRatePct}% WR).`);
        continue;
      }
      const expRet = mlModel.predictExpectedReturn(feat, "SHORT");
      const probs = mlModel.predictProbs(feat);
      if (mlModel.promotionStatus === "ACTIVE" && (probs.edgeShort <= -0.18 || expRet.expectedNetReturnPct <= -0.35)) {
        logBlock("SHORT", feat, `[Garde ML Actif] SHORT ${sym} bloqué (E[r] net ${expRet.expectedNetReturnPct >= 0 ? "+" : ""}${expRet.expectedNetReturnPct}%).`);
        continue;
      }
      const hyst = passesTurnoverHysteresis({ mlActive: mlModel.promotionStatus === "ACTIVE", expectedNetReturnPct: expRet.expectedNetReturnPct, probEdge: probs.edgeShort });
      if (!hyst.passed) { logBlock("SHORT", feat, hyst.reason!); continue; }

      const sizing = mlModel.computeKellySizing({
        features: feat, side: "SHORT", equityUsd: liveProj.totalEquityUsd, cashUsd: liveProj.cashUsd,
        currentGrossExposureUsd: liveProj.positionsValueUsd, requestedAllocPct: Math.min(34, Math.max(15, dec.allocation_pct)),
        stopDistanceFrac: Math.max(0.025, (sig.chandelierShortStop4h - sig.priceUsd) / sig.priceUsd),
      });
      if (sizing.notionalUsd >= 10 && liveProj.cashUsd >= sizing.notionalUsd) {
        try {
          const res = executePaperOrder(db, {
            clientRequestId: `AI_SHORT_${sym}_${Date.now()}`, assetKey: sig.assetKey, symbol: sig.symbol,
            side: "SHORT", orderType: "MARKET", notionalUsd: sizing.notionalUsd, currentPriceUsd: sig.priceUsd,
            stopLossUsd: sig.chandelierShortStop4h, regime: aiOut.regime_assessment, riskProfile: "CONVEXITY",
            rationale: `[IA ${brainUsed} • SHORT ${sizing.reason}] ${dec.quant_reason}`.slice(0, 480),
          });
          ordersExecuted++;
          actionsExecuted.push(res.message);
        } catch (err) { actionsExecuted.push(`SHORT ${sym} bloqué : ${err instanceof Error ? err.message : String(err)}`); }
      }
    } else if (dec.action === "BUY") {
      const ob = orderBooks.get(sig?.binanceSymbol ?? "");
      const isCapitulation = currentFearGreed <= 15 && (ob?.bidAskImbalance ?? 0) >= 0.25 && dec.conviction_0_100 >= 70;
      if (!sig || (!sig.aboveEma50_4h && !isCapitulation)) {
        actionsExecuted.push(`[Garde-Fou Quant] Achat ${sym} bloqué (sous EMA50 4h et hors Capitulation Extrême).`);
        continue;
      }
      const feat = getFeatures(sig);
      const expRet = mlModel.predictExpectedReturn(feat, "LONG");
      const probs = mlModel.predictProbs(feat);
      if (mlModel.promotionStatus === "ACTIVE" && expRet.expectedNetReturnPct <= -0.45 && !isCapitulation) {
        logBlock("LONG", feat, `[Garde ML Actif] Achat ${sym} bloqué : E[r] net ${expRet.expectedNetReturnPct}%.`);
        continue;
      }
      const hyst = passesTurnoverHysteresis({ mlActive: mlModel.promotionStatus === "ACTIVE" && !isCapitulation, expectedNetReturnPct: expRet.expectedNetReturnPct, probEdge: probs.edgeLong });
      if (!hyst.passed) { logBlock("LONG", feat, hyst.reason!); continue; }

      const sizing = mlModel.computeKellySizing({
        features: feat, side: "LONG", equityUsd: liveProj.totalEquityUsd, cashUsd: liveProj.cashUsd,
        currentGrossExposureUsd: liveProj.positionsValueUsd, requestedAllocPct: Math.min(isCapitulation && !sig.aboveEma50_4h ? 22 : 34, Math.max(15, dec.allocation_pct)),
        stopDistanceFrac: Math.max(0.025, (sig.priceUsd - sig.chandelierStop4h) / sig.priceUsd),
      });
      if (sizing.notionalUsd >= 10 && liveProj.cashUsd >= sizing.notionalUsd) {
        try {
          const res = executePaperOrder(db, {
            clientRequestId: `AI_BUY_${sym}_${Date.now()}`, assetKey: sig.assetKey, symbol: sig.symbol,
            side: "BUY", orderType: "MARKET", notionalUsd: sizing.notionalUsd, currentPriceUsd: sig.priceUsd,
            stopLossUsd: sig.chandelierStop4h, regime: aiOut.regime_assessment, riskProfile: "CONVEXITY",
            rationale: `[IA ${brainUsed} • LONG ${sizing.reason}] ${dec.quant_reason}`.slice(0, 480),
          });
          ordersExecuted++;
          actionsExecuted.push(res.message);
        } catch (err) { actionsExecuted.push(`Achat ${sym} bloqué : ${err instanceof Error ? err.message : String(err)}`); }
      }
    }
  }
  return { actionsExecuted, ordersExecuted };
}
