import Database from "better-sqlite3";
import { executePaperOrder, getPaperPortfolioProjection } from "../execution/paper-engine";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { MlFeatureVector, OnlineMlModelSummary } from "../quant/online-ml";
import { checkSectorDiversification, passesTurnoverHysteresis } from "../quant/portfolio-optimizer";
import { assessPreTradeExecutionCost } from "../quant/execution-cost-guard";
import { computePortfolioRiskBudget } from "../quant/portfolio-risk-budget";
import { recordShadowBlockedExperience } from "../quant/ml/counterfactual-tracker";
import { NewsShockAssessment } from "../news/shock-detector";
import { loadCachedSocialMoodSnapshot } from "../news/social-mood";
import { AutonomousDecisionOutput, OrderBookMicro } from "./brains/types";
import { readClosedLifecycles, directionalLossPause } from "../execution/trade-lifecycles";
import { entrySignalReason, entryRiskEnvelope } from "../quant/entry-risk-envelope";
import { realizedEntryReason } from "../quant/realized-entry-policy";
import { isExternalBrain } from "./operational-brain";
import { operationalPrediction, operationalSizing } from "./operational-ml";
import { getActiveExchangeVenue } from "../execution/exchange-venues";
import { OkxPaperTwinAdapter } from "../execution/execution-adapter";
import type { OkxSpotInstrument } from "../execution/okx-instruments";
import type { OkxOrderbookSnapshot } from "../execution/okx-orderbook-cost";
export { applyMechanicalProfitLocks } from "./profit-locks";
/** Exits bypass entry guards. Openings share the same checks across all brains. */
export function executeValidatedDecisions(params: {
  db: Database.Database;
  aiOut: AutonomousDecisionOutput;
  brainUsed: string;
  sigBySym: Map<string, IntradayBreakoutSignal>;
  orderBooks: Map<string, OrderBookMicro>;
  mlModel: OnlineMlModelSummary;
  currentFearGreed: number;
  btcChange24hPct?: number;
  blackSwanShock?: NewsShockAssessment;
  getFeatures: (sig: IntradayBreakoutSignal) => MlFeatureVector;
  blockReasons?: Map<string, string>;
  okxCatalog?: Map<string, OkxSpotInstrument>;
  okxOrderbooks?: Map<string, OkxOrderbookSnapshot | null>;
}): { actionsExecuted: string[]; ordersExecuted: number } {
  const { db, aiOut, brainUsed, sigBySym, orderBooks, mlModel, currentFearGreed, blackSwanShock, getFeatures } = params;
  const btcChg = params.btcChange24hPct ?? 0;
  const socialMood = loadCachedSocialMoodSnapshot(db);
  const actionsExecuted: string[] = [];
  let ordersExecuted = 0;
  if(isExternalBrain(brainUsed)) return {ordersExecuted,actionsExecuted:["Avis externe non exécutable : ordre bloqué par gouvernance."]};
  const venue = getActiveExchangeVenue(db);
  let closed = readClosedLifecycles(db);
  const fifteenMinAgo = new Date(Date.now() - 15 * 60_000).toISOString();
  const shortArm = mlModel.bandit?.arms.find((a) => a.arm === "BREAKDOWN_SHORT");
  const shortBanditBleeding = Boolean(
    mlModel.promotionStatus === "ACTIVE" && shortArm && shortArm.pulls >= 6 && shortArm.discountedWinRatePct < 30 && shortArm.avgNetReturnPct <= -0.7
  );
  const isExit = (action: string): action is "SELL" | "COVER" => action === "SELL" || action === "COVER";
  const decisions = [...aiOut.decisions].sort((a, b) => Number(isExit(b.action)) - Number(isExit(a.action)));
  for (const dec of decisions) {
    const sym = dec.symbol.toUpperCase();
    if (dec.action === "HOLD") continue;
    const liveProj = getPaperPortfolioProjection(db);
    const sig = sigBySym.get(sym);
    if (isExit(dec.action)) {
      const pos = liveProj.positions.find((p) => p.symbol.toUpperCase() === sym);
      if (!pos) continue;
      if (!sig || !Number.isFinite(sig.priceUsd) || sig.priceUsd <= 0) { actionsExecuted.push(`Clôture ${sym} refusée : cotation fraîche indisponible.`); continue; }
      try {
        const res = executePaperOrder(db, {
          clientRequestId: `AI_CLOSE_${sym}_${Math.floor(Date.now() / 300_000)}`, assetKey: pos.assetKey, symbol: pos.symbol,
          side: pos.direction === "SHORT" ? "COVER" : "SELL", orderType: "MARKET", closeAll: true, currentPriceUsd: sig.priceUsd,
          advUsd: sig.quoteVolume24hUsd, dailyVol: sig.atr4hPct * 0.0155, regime: aiOut.regime_assessment, riskProfile: "CONVEXITY",
          rationale: `[IA ${brainUsed}] ${dec.quant_reason} | Actu: ${dec.news_factor}`.slice(0, 480),
        });
        ordersExecuted++; actionsExecuted.push(res.message); closed = readClosedLifecycles(db);
      } catch (err) { actionsExecuted.push(`Clôture ${sym} refusée : ${err instanceof Error ? err.message : String(err)}`); }
      continue;
    }
    const recentOrd = db.prepare("SELECT id FROM paper_orders WHERE symbol = ? AND created_at > ? LIMIT 1").get(sym, fifteenMinAgo);
    const reject = (category: string, detail: string) => {
      params.blockReasons?.set(sym, category);
      actionsExecuted.push(detail);
    };
    if (recentOrd) { reject("pause de 15 min", `[Cooldown 15m] ${dec.action} ${sym} ignoré pour éviter le sur-trading.`); continue; }
    if (liveProj.positions.some((p) => p.symbol.toUpperCase() === sym)) continue;
    if (liveProj.positions.length >= 5) { reject("portefeuille complet", `${dec.action} ${sym} refusé : portefeuille complet.`); continue; }
    const side: "LONG" | "SHORT" = dec.action === "SHORT" ? "SHORT" : "LONG";
    if (side === "SHORT" && !venue.allowShort) { reject("spot uniquement", `[Place ${venue.shortLabel}] SHORT ${sym} bloqué (compte Spot réel UE sans levier).`); continue; }
    if (!Number.isFinite(dec.allocation_pct) || dec.allocation_pct <= 0) { reject("allocation invalide", `[Taille] ${dec.action} ${sym} refusé : allocation nulle ou invalide.`); continue; }
    if (blackSwanShock && blackSwanShock.severity !== "NONE") {
      const blocksThis = blackSwanShock.severity === "CAUTION_PAUSE_ENTRIES" || (side === "LONG" && (blackSwanShock.marketWide || blackSwanShock.affectedSymbols.includes(sym)));
      if (blocksThis) { reject("choc de marché", `${blackSwanShock.detail} (${dec.action} ${sym} bloqué).`); continue; }
    }
    const secCheck = checkSectorDiversification(liveProj.positions, sym, 2);
    if (!secCheck.allowed) { reject("concentration sectorielle", secCheck.reason!); continue; }
    const logBlock = (s: "LONG" | "SHORT", feat: MlFeatureVector, reason: string) => {
      reject(reason.match(/^\[([^\]]+)\]/)?.[1] ?? "filtre d'exécution", reason);
      if (sig && !params.blockReasons) {
        recordShadowBlockedExperience(db, {
          assetKey: sig.assetKey, symbol: sig.symbol, blockedSide: s, brainUsed,
          entryPriceUsd: sig.priceUsd, features: feat, predictedProb: mlModel.predictWinProb(feat, s), guardReason: reason,
        });
      }
    };
    const ob = orderBooks.get(sig?.binanceSymbol ?? "");
    const isCapitulation = side === "LONG" && currentFearGreed <= 15 && (ob?.bidAskImbalance ?? 0) >= 0.25 && dec.conviction_0_100 >= 75 && Boolean(sig?.aboveVwap15m) && liveProj.positions.length === 0;
    if (side === "SHORT" && (!sig || sig.aboveEma50_4h)) {
      reject("tendance 4 h", `[Garde-Fou Quant] SHORT ${sym} bloqué (au-dessus EMA50 4h ou hors scanner).`);
      continue;
    }
    if (side === "LONG" && (!sig || (aiOut.regime_assessment === "DEFENSIVE_CASH" && !isCapitulation) || (!sig.aboveEma50_4h && !isCapitulation))) {
      reject("régime ou tendance 4 h", `[Garde-Fou Quant] Achat ${sym} bloqué (régime ${aiOut.regime_assessment} / sous EMA50 4h hors Capitulation validée).`);
      continue;
    }
    if (!sig || sig.hasCompleteHistory === false || sig.quoteVolume24hUsd < 1_000_000 || /Listing trop récent|Historique 4h\/1h insuffisant/i.test(sig.reason)) {
      if (sig) actionsExecuted.push(`[Garde-Fou Éligibilité] ${dec.action} ${sym} bloqué (${sig.reason}).`);
      continue;
    }
    const signalReason = entrySignalReason(sig, side, btcChg);
    if (signalReason || directionalLossPause(closed, side)) { reject("validation directionnelle", `[Garde Directionnel] ${sym} bloqué : ${signalReason ?? "3 pertes réalisées consécutives, pause 60 min"}.`); continue; }
    const evidenceReason=realizedEntryReason({db,portfolio:liveProj,signal:sig,side,orderBook:ob,closed});
    if(evidenceReason){reject("discipline réalisée",`[Discipline] ${sym} : ${evidenceReason}.`);continue;}
    const feat = getFeatures(sig);
    // F2 — Choppiness & Kaufman Efficiency Ratio Shield (eliminates whipsaw fee bleed in pure chop)
    if (sig.isChopShieldActive && !isCapitulation) {
      logBlock(side, feat, `[Bouclier Chop] ${dec.action} ${sym} bloqué (CHOP=${sig.choppiness14}, ER=${sig.efficiencyRatio14}) — frais épargnés.`);
      continue;
    }
    const { expRet, probs } = operationalPrediction(mlModel, feat, side);
    // Codex Priority #2: Real Execution Cost & Spread Guard
    const costGuard = assessPreTradeExecutionCost({
      signal: sig, side, orderBook: ob, fundingPct: feat.fundingPct,
      mlActive: mlModel.promotionStatus === "ACTIVE" && !isCapitulation,
      expectedRawReturnPct: expRet.expectedRawReturnPct,
      takerFeeBps: venue.takerFeeBps, allowShort: venue.allowShort,
    });
    if (!costGuard.allowed) { logBlock(side, feat, costGuard.reason!); continue; }
    // Codex Priority #3: Portfolio Covariance/Vol Budget & Continuous Drawdown Throttle g(D)*m_t
    const portBudget = computePortfolioRiskBudget({
      portfolio: liveProj, sigBySym, candidateAtr4hPct: sig.atr4hPct,
      candidateWeightFrac: Math.min(0.20, Math.max(0, dec.allocation_pct / 100)), candidateSide: side,
    });
    if (portBudget.circuitBreakerActive) { logBlock(side, feat, portBudget.reason); continue; }
    if (side === "SHORT") {
      if ((currentFearGreed <= 15 && btcChg >= 2.0) || btcChg >= 3.5) { logBlock("SHORT", feat, `[Garde Anti-Squeeze] SHORT ${sym} bloqué (BTC +${btcChg.toFixed(1)} %, F&G ${currentFearGreed}/100).`); continue; }
      if (shortBanditBleeding && !sig.breakdown4h) { logBlock("SHORT", feat, `[Garde Bandit UCB1] SHORT faible ${sym} bloqué (BREAKDOWN_SHORT ${shortArm?.discountedWinRatePct}% WR).`); continue; }
      if (mlModel.promotionStatus === "ACTIVE" && (probs.edgeShort <= -0.18 || expRet.expectedNetReturnPct <= -0.35)) { logBlock("SHORT", feat, `[Garde ML Actif] SHORT ${sym} bloqué (E[r] net ${expRet.expectedNetReturnPct >= 0 ? "+" : ""}${expRet.expectedNetReturnPct}%).`); continue; }
    } else {
      const longArm = mlModel.bandit?.arms.find((a) => a.arm === "MOMENTUM_LONG");
      const longBanditBleeding = Boolean(mlModel.promotionStatus === "ACTIVE" && longArm && longArm.pulls >= 6 && longArm.discountedWinRatePct < 30 && longArm.avgNetReturnPct <= -0.5);
      if (longBanditBleeding && !(sig.breakout4h && sig.explosiveScore >= 75) && !isCapitulation) { logBlock("LONG", feat, `[Garde Bandit UCB1] LONG faible ${sym} bloqué (MOMENTUM_LONG ${longArm?.discountedWinRatePct}% WR).`); continue; }
      if (mlModel.promotionStatus === "ACTIVE" && expRet.expectedNetReturnPct <= -0.45 && !isCapitulation) { logBlock("LONG", feat, `[Garde ML Actif] Achat ${sym} bloqué : E[r] net ${expRet.expectedNetReturnPct}%.`); continue; }
    }
    const hyst = passesTurnoverHysteresis({
      mlActive: mlModel.promotionStatus === "ACTIVE" && !isCapitulation,
      expectedNetReturnPct: expRet.expectedNetReturnPct,
      probEdge: side === "SHORT" ? probs.edgeShort : probs.edgeLong,
    });
    if (!hyst.passed) { logBlock(side, feat, hyst.reason!); continue; }
    const maxAlloc = side === "LONG" && isCapitulation ? 15 : 20;
    const stopDist = side === "SHORT"
      ? Math.max(0.025, (sig.chandelierShortStop4h - sig.priceUsd) / sig.priceUsd)
      : Math.max(0.025, (sig.priceUsd - sig.chandelierStop4h) / sig.priceUsd);
    const socialAgeMin = socialMood ? (Date.now() - Date.parse(socialMood.observedAt)) / 60_000 : 999;
    const socialFresh = Boolean(socialMood && Number.isFinite(socialAgeMin) && socialAgeMin >= -5 && socialAgeMin <= 90 && socialMood.summary.effectiveSampleSize >= 5);
    const crowdingScale = side === "LONG" && socialFresh && socialMood?.summary.crowdingEuphoriaFlag ? 0.75 : 1.0;
    const sizing = operationalSizing(mlModel, {
      features: feat, side, equityUsd: liveProj.totalEquityUsd, cashUsd: liveProj.cashUsd,
      currentGrossExposureUsd: liveProj.positions.reduce((sum, p) => sum + p.qty * p.lastPriceUsd, 0),
      requestedAllocPct: Math.min(maxAlloc, Math.max(0, dec.allocation_pct)) * portBudget.combinedRiskScalar * crowdingScale,
      stopDistanceFrac: stopDist, roundTripCostPct: costGuard.estimatedRoundTripCostPct,
    });
    const recentOpening = Boolean(db.prepare("SELECT id FROM paper_orders WHERE side IN ('BUY','SHORT') AND status='FILLED' AND created_at>? LIMIT 1").get(new Date(Date.now()-3600_000).toISOString()));
    const guarded = entryRiskEnvelope({portfolio:liveProj,signal:sig,side,orderBook:ob,roundTripCostPct:costGuard.estimatedRoundTripCostPct,requestedPct:dec.allocation_pct,admissibleUsd:sizing.notionalUsd,shadow:mlModel.promotionStatus==="SHADOW",recentOpening,minOrderUsd:venue.minOrderUsd});
    if (!guarded.notionalUsd) { reject("taille ou budget de risque", `[Taille] ${dec.action} ${sym} refusé : ${guarded.reason} (${sizing.reason})`); continue; }
    let finalStopUsd = side === "SHORT" ? sig.chandelierShortStop4h : sig.chandelierStop4h;
    let venueTag = `C_RT=${costGuard.estimatedRoundTripCostPct}%`;
    if (venue.id === "OKX_EUROPE_SPOT" && side === "LONG" && params.okxCatalog) {
      const okxCheck = OkxPaperTwinAdapter.verifyPreTrade({ symbol: sym, notionalUsd: guarded.notionalUsd, stopPriceUsd: finalStopUsd, instrument: params.okxCatalog.get(sym), orderbook: params.okxOrderbooks?.get(sym) ?? null });
      if (!okxCheck.allowed) { reject("vérification OKX Europe", okxCheck.reason!); continue; }
      if (okxCheck.antiDust?.roundedStopUsd) finalStopUsd = okxCheck.antiDust.roundedStopUsd;
      venueTag = `OKX ${okxCheck.instId} C_RT=${okxCheck.cost!.roundTripCostPct}%`;
    }
    try {
      const res = executePaperOrder(db, {
        clientRequestId: `AI_${dec.action}_${sym}_${Math.floor(Date.now() / 300_000)}`, assetKey: sig.assetKey, symbol: sig.symbol, side: dec.action, orderType: "MARKET",
        notionalUsd: guarded.notionalUsd, currentPriceUsd: sig.priceUsd, halfSpreadBps: costGuard.spreadPct * 50, advUsd: sig.quoteVolume24hUsd, dailyVol: sig.atr4hPct * 0.0155,
        stopLossUsd: finalStopUsd, regime: aiOut.regime_assessment, riskProfile: "CONVEXITY",
        rationale: `[IA ${brainUsed} • ${dec.action} ${guarded.reason} • ${sizing.reason} • ${venueTag}] ${dec.quant_reason}`.slice(0, 480),
      });
      ordersExecuted++; actionsExecuted.push(res.message);
    } catch (err) {
      reject("refus du moteur papier", `${dec.action} ${sym} bloqué : ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { actionsExecuted, ordersExecuted };
}
