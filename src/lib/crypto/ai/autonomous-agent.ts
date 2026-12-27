import Database from "better-sqlite3";
import { trainOnlineMlModel } from "../quant/online-ml";
import { replayMaturedMlExperiences } from "../quant/ml/opportunity-replay";
import type { MarketPulse } from "../execution/market-pulse";
import { selectDirectionalContext } from "../execution/scan-selection";
import { rankAlphaCandidates } from "../quant/alpha-ranker";
import { fetchSqueezeMetricsBatch } from "../quant/squeeze-alpha";
import { assessBlackSwanShock } from "../news/shock-detector";
import { loadCachedSocialMoodSnapshot } from "../news/social-mood";
import { getPaperPortfolioProjection } from "../execution/paper-engine";
import { getActiveExchangeVenue } from "../execution/exchange-venues";
import { recordCycleMarketTelemetry } from "../db/telemetry-recorder";
import { runStorageGovernor } from "../db/storage-governor";
import { fetchOkxSpotUsdcCatalog, type OkxSpotInstrument } from "../execution/okx-instruments";
import { fetchOkxSpotOrderbook, type OkxOrderbookSnapshot } from "../execution/okx-orderbook-cost";
import {
  compute30DayOperationalTracker,
  recordLiveEquitySnapshot,
  refreshLiveBinanceQuotes,
  runLiveAutoPilotCycle,
} from "../execution/live-autopilot";
import { AutonomousCycleReport, AutonomousProgressEvent } from "./brains/types";
import { PreferredBrain, TradingBrainChain } from "./brains/brain-chain";
import { governedQuantDecision, appendAdvisoryReview } from "./operational-brain";
import type { BrainExecutionContext } from "./brains/types";
import { GeminiBrainStrategy } from "./brains/gemini-brain";
import { OpenAiBrainStrategy } from "./brains/openai-brain";
import { buildOptimizedAiDossier } from "./dossier-builder";
import { insertAiAgentCycle, recordCycleMlExperiences } from "./cycle-repo";
import {
  computeSectorPerf24h,
  createCanonicalMlFeatureResolver,
  hydrateTopCandidatesContext,
  maybeRefreshNewsAndMacro,
} from "./market-context";
import { applyMechanicalProfitLocks, executeValidatedDecisions } from "./risk-guards";
import { buildPostExecutionNovaSummary } from "./nova-narrator";
export { AutonomousDecisionSchema } from "./brains/types";
export type { AutonomousCycleReport, AutonomousDecisionOutput, AutonomousProgressEvent } from "./brains/types";
export { buildDeterministicQuantDecision } from "./brains/quant-brain";
export { buildOptimizedAiDossier } from "./dossier-builder";
/**
 * Facade Pattern (<= 200 lines): orchestrates the 100% Autonomous Crypto Cycle
 * using SOLID strategies (TradingBrainChain), Dossier Builder, Risk Guards, Repository, and Online ML + Bandit.
 */
export async function runAutonomousAiTradingCycle(
  db: Database.Database,
  options: {
    preferredBrain?: PreferredBrain;
    onProgress?: (ev: AutonomousProgressEvent) => void;
    brainChain?: TradingBrainChain;
    marketPulse?: MarketPulse;
  } = {}
): Promise<AutonomousCycleReport> {
  const emit = (step: string, detail: string, pct: number) => options.onProgress?.({ step, detail, pct });
  const now = new Date().toISOString();
  const portfolioBefore = getPaperPortfolioProjection(db);
  const equityBefore = portfolioBefore.totalEquityUsd;
  const previousQuotes = db.prepare(`SELECT asset_key, last_price_usd FROM crypto_assets
    WHERE last_price_usd > 0 AND updated_at BETWEEN ? AND ?`).all(
    new Date(Date.parse(now) - 35 * 60_000).toISOString(), new Date(Date.parse(now) - 60_000).toISOString(),
  ) as Array<{ asset_key: string; last_price_usd: number }>;
  emit("quotes", "Découverte & prix en direct de 120+ cryptos liquides Binance Spot...", 12);
  const quotes = await refreshLiveBinanceQuotes(db);
  // Enforce existing stops from fresh quotes before slow network/ML work.
  const immediate = applyMechanicalProfitLocks({db,now,regime:"SENTINEL",quoteOnly:true,
    sigBySym:new Map(quotes.map(q=>[q.symbol.toUpperCase(),q]))});
  const previousPrices = new Map(previousQuotes.map((q) => [q.asset_key, q.last_price_usd]));
  const impulses = new Map(quotes.flatMap((q) => {
    const previous = previousPrices.get(q.assetKey);
    const pulse = options.marketPulse?.impulses[q.binanceSymbol];
    return Number.isFinite(pulse) ? [[q.assetKey, pulse!] as const] : previous ? [[q.assetKey, (q.priceUsd / previous - 1) * 100] as const] : [];
  }));
  const sectorPerf24h = computeSectorPerf24h(quotes);
  const activeVenue = getActiveExchangeVenue(db);
  const okxRes = activeVenue.id === "OKX_EUROPE_SPOT" ? await fetchOkxSpotUsdcCatalog() : null;
  const okxCatalog: Map<string, OkxSpotInstrument> | undefined = activeVenue.id === "OKX_EUROPE_SPOT" ? (okxRes?.byBase ?? new Map()) : undefined;
  const eligibleSymbols = okxCatalog && okxCatalog.size > 0 ? new Set(okxCatalog.keys()) : undefined;
  emit("intraday_scan", `${quotes.length} cryptos scannées — Actus/Macro (cap 5.5s) + Scan Multi-Timeframe Top 30${eligibleSymbols ? ` (${eligibleSymbols.size} paires OKX USDC)` : ""}...`, 30);
  const newsWithCap = maybeRefreshNewsAndMacro(
    db, quotes.slice(0, 8).map(q => ({ assetKey: q.assetKey, binanceSymbol: q.binanceSymbol }))
  ).catch(() => false);
  const [didSyncNews, mechScan, newlyEval] = await Promise.all([
    newsWithCap,
    runLiveAutoPilotCycle(db, { executeTrades: false, maxOpenPositions: 5, preloadedQuotes: quotes, impulses, eligibleSymbols }),
    replayMaturedMlExperiences(db),
  ]);
  if (!didSyncNews) emit("news_macro_cached", "Actus & Macro en cache (< 8 min ou cap latence 5.5s).", 42);
  const top10 = selectDirectionalContext(mechScan.signals, 10);
  const [orderBooks, squeezeBySym] = await Promise.all([
    hydrateTopCandidatesContext(db, top10, emit),
    fetchSqueezeMetricsBatch(top10),
  ]);
  const sigBySym = new Map(mechScan.signals.map((s) => [s.symbol.toUpperCase(), s]));
  const mechLock = applyMechanicalProfitLocks({ db, now, regime: mechScan.regime, sigBySym });
  const actionsExecuted = [...immediate.actionsExecuted, ...mechLock.actionsExecuted];
  let ordersExecuted = immediate.ordersExecuted + mechLock.ordersExecuted;
  // F1 — Deterministic Black-Swan News & 15m Rolling Flash-Crash Shield
  const btcReturn15m = sigBySym.get("BTC")?.return15mPct ?? 0;
  const assetReturns15m = new Map(mechScan.signals.map((s) => [s.symbol.toUpperCase(), s.return15mPct ?? 0]));
  const blackSwanShock = assessBlackSwanShock({
    db, btcReturn15mPct: btcReturn15m, assetReturns15m,
    heldSymbols: getPaperPortfolioProjection(db).positions.map((p) => p.symbol),
  });
  if (blackSwanShock.severity !== "NONE") actionsExecuted.push(blackSwanShock.detail);
  const mlModel = trainOnlineMlModel(db, { replayedOnly: true });
  if (newlyEval > 0) {
    emit("ml_train", `${newlyEval} observations rejouées sur 4 h · ML ${mlModel.promotionStatus}.`, 63);
  }
  const fngRow = db
    .prepare("SELECT value FROM crypto_macro_snapshots WHERE series_id = 'CRYPTO_FEAR_GREED' ORDER BY observed_at DESC LIMIT 1")
    .get() as { value: number } | undefined;
  const currentFearGreed = fngRow?.value ?? 50;
  const getFeatures = createCanonicalMlFeatureResolver({
    db, orderBooks, dispersionPct: mechScan.dispersionPct, btcChange24hPct: mechScan.btcChange24hPct, currentFearGreed,
  });
  // Cross-Sectional Alpha Ranking (Idiosyncratic Alpha + ΔOI/Funding Squeeze Fuel) + Convexity Accelerator
  const usableSignals = mechScan.signals.filter((s) => s.hasCompleteHistory !== false);
  const rankedSignals = rankAlphaCandidates({ signals: usableSignals, btcChange24hPct: mechScan.btcChange24hPct, mlModel, getFeatures, squeezeBySym }).map((r) => r.signal);
  for (const rs of rankedSignals) sigBySym.set(rs.symbol.toUpperCase(), rs);
  // Pyramiding/rotation are disabled in governed V3 until independently validated out of sample.
  const projForAi = getPaperPortfolioProjection(db);
  const { prompt, sha256, stats } = buildOptimizedAiDossier({
    db, portfolio: projForAi, regime: mechScan.regime, dispersionPct: mechScan.dispersionPct,
    btcChange24hPct: mechScan.btcChange24hPct, signals: rankedSignals, orderBooks, sectorPerf24h, mlModel, getFeatures,
  });
  emit("dossier_ready", `Dossier IA prêt (${stats.candidatesAnalyzed} leaders / ${quotes.length} cryptos, ${stats.orderbooksFetched} carnets)...`, 66);
  const cfgModel = db.prepare("SELECT value FROM crypto_config WHERE key = 'codex_model'").get() as { value: string } | undefined;
  const brainChain = options.brainChain ?? new TradingBrainChain(new GeminiBrainStrategy(db), undefined, undefined, new OpenAiBrainStrategy(db));
  const priorityAnalysis = blackSwanShock.severity !== "NONE" || Math.abs(btcReturn15m) >= 1.5 ||
    rankedSignals.some((signal) => (signal.action === "BUY_BREAKOUT" || signal.action === "SHORT_BREAKDOWN") &&
      Math.max(signal.explosiveScore, signal.shortScore) >= 80 && (signal.rvol1h >= 1.5 || Math.abs(signal.return15mPct ?? 0) >= 2));
  const brainContext:BrainExecutionContext = {
    deadlineAtMs: Date.parse(now) + 36_000, prompt, portfolio: projForAi, regime: mechScan.regime, dispersionPct: mechScan.dispersionPct,
    analysisPriority: options.marketPulse?.urgent || blackSwanShock.severity === "CRITICAL_FLASH_SHIELD" || Math.abs(btcReturn15m) >= 2.5 ? "emergency" : priorityAnalysis ? "priority" : "routine",
    btcChange24hPct: mechScan.btcChange24hPct, signals: rankedSignals, mlModel, codexModel: cfgModel?.value, allowShort: activeVenue.allowShort, emit,
  };
  const {output:aiOut,brainUsed}=governedQuantDecision(brainContext);
  aiOut.regime_assessment = mechScan.regime;
  const posDirBySym = new Map(projForAi.positions.map((p) => [p.symbol.toUpperCase(), p.direction]));
  for (const d of aiOut.decisions) {
    const dir = posDirBySym.get(d.symbol.toUpperCase());
    if (dir === "LONG" && d.action === "COVER") d.action = "SELL";
    if (dir === "SHORT" && d.action === "SELL") d.action = "COVER";
  }
  const okxOrderbooks = new Map<string, OkxOrderbookSnapshot | null>();
  if (okxCatalog) {
    const buySyms = [...new Set(aiOut.decisions.filter((d) => d.action === "BUY").map((d) => d.symbol.toUpperCase()))];
    await Promise.all(buySyms.map(async (sym) => {
      const inst = okxCatalog.get(sym);
      if (inst) okxOrderbooks.set(sym, await fetchOkxSpotOrderbook(inst.instId));
    }));
  }
  emit("execute", `Validation Garde-Fous Quant, OKX Europe & Kelly (${brainUsed})...`, 92);
  const blockReasons = new Map<string, string>();
  const execRes = executeValidatedDecisions({
    db, aiOut, brainUsed, sigBySym, orderBooks, mlModel, currentFearGreed,
    btcChange24hPct: mechScan.btcChange24hPct, blackSwanShock, getFeatures, blockReasons, okxCatalog, okxOrderbooks,
  });
  ordersExecuted += execRes.ordersExecuted;
  actionsExecuted.push(...execRes.actionsExecuted);
  if (actionsExecuted.length === 0) {
    actionsExecuted.push(`Cerveau ${brainUsed} : discipline respectée, aucun ordre forcé sur ce cycle.`);
  }
  // Advice happens only AFTER the executable decision; latency cannot postpone fills.
  await appendAdvisoryReview(brainChain,options.preferredBrain??"AUTO",brainContext,aiOut);
  recordCycleMlExperiences({
    db, topCandidates: rankedSignals, aiOut, postProj: getPaperPortfolioProjection(db),
    brainUsed, mlModel, getFeatures, createdAt: new Date().toISOString(),
    replay: { cycleStartedAt: now, before: portfolioBefore, orderBooks, blockReasons, marketRegime: mechScan.regime },
  });
  const finalProj = getPaperPortfolioProjection(db, { persistHwm: true });
  recordLiveEquitySnapshot(db, finalProj, aiOut.regime_assessment);
  const profitUsd = Number((finalProj.totalEquityUsd - finalProj.initialVirtualEquityUsd).toFixed(2));
  const profitPct = finalProj.initialVirtualEquityUsd > 0 ? Number(((profitUsd / finalProj.initialVirtualEquityUsd) * 100).toFixed(2)) : 0;
  const socialSnap = loadCachedSocialMoodSnapshot(db);
  recordCycleMarketTelemetry({ db, observedAt: now, signals: rankedSignals, orderBooks, okxOrderbooks, btcChange24hPct: mechScan.btcChange24hPct, fearGreed: currentFearGreed, socialMoodScore: socialSnap?.summary.moodScore ?? 0 });
  runStorageGovernor(db);
  const novaLine = buildPostExecutionNovaSummary({ universeScannedCount: quotes.length, deepScannedCount: usableSignals.length, aiOut, actionsExecuted, ordersExecuted, portfolio: finalProj, blackSwanShock, mlModel, socialMoodLabel: socialSnap?.summary.moodLabel });
  const cycleId = insertAiAgentCycle(db, {
    now, brainUsed, aiOut, mascotLineOverride: novaLine, dispersionPct: mechScan.dispersionPct, sha256,
    actionsExecuted, ordersExecuted, equityBefore, equityAfter: finalProj.totalEquityUsd, profitUsd, profitPct,
  });
  emit("done", `Cycle #${cycleId} terminé (${brainUsed}) — ${ordersExecuted} ordre(s), ${quotes.length} cryptos scannées, capital ${finalProj.totalEquityUsd.toFixed(2)} $.`, 100);
  return {
    cycleId, runAt: now, brainUsed, regime: aiOut.regime_assessment,
    dispersionPct: mechScan.dispersionPct, btcChange24hPct: mechScan.btcChange24hPct,
    mascotOneLiner: novaLine, marketThesis: aiOut.market_thesis,
    sectorRotationView: aiOut.sector_rotation_view, selfCritique: aiOut.self_critique,
    decisions: aiOut.decisions, actionsExecuted, ordersExecuted,
    signals: rankedSignals, portfolio: finalProj,
    tracker30d: compute30DayOperationalTracker(db, finalProj), contextSha256: sha256, contextStats: stats,
  };
}
