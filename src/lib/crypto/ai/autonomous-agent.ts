import Database from "better-sqlite3";
import { evaluateMaturedMlExperiences, trainOnlineMlModel } from "../quant/online-ml";
import { rankAlphaCandidates } from "../quant/alpha-ranker";
import { fetchSqueezeMetricsBatch } from "../quant/squeeze-alpha";
import { runConvexityAccelerator } from "../quant/convexity-accelerator";
import { assessBlackSwanShock } from "../news/shock-detector";
import { loadCachedSocialMoodSnapshot } from "../news/social-mood";
import { getPaperPortfolioProjection } from "../execution/paper-engine";
import {
  compute30DayOperationalTracker,
  recordLiveEquitySnapshot,
  refreshLiveBinanceQuotes,
  runLiveAutoPilotCycle,
} from "../execution/live-autopilot";
import { AutonomousCycleReport, AutonomousProgressEvent } from "./brains/types";
import { PreferredBrain, TradingBrainChain } from "./brains/brain-chain";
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
  } = {}
): Promise<AutonomousCycleReport> {
  const emit = (step: string, detail: string, pct: number) => options.onProgress?.({ step, detail, pct });
  const now = new Date().toISOString();
  const equityBefore = getPaperPortfolioProjection(db).totalEquityUsd;

  emit("quotes", "Découverte & prix en direct de 120+ cryptos liquides Binance Spot...", 12);
  const quotes = await refreshLiveBinanceQuotes(db);
  const sectorPerf24h = computeSectorPerf24h(quotes);

  emit("intraday_scan", `${quotes.length} cryptos scannées — Actus/Macro (cap 5.5s) + Scan Multi-Timeframe Top 24...`, 30);
  let newsTimer: ReturnType<typeof setTimeout> | null = null;
  const newsWithCap = Promise.race([
    maybeRefreshNewsAndMacro(
      db,
      quotes.slice(0, 8).map((q) => ({ assetKey: q.assetKey, binanceSymbol: q.binanceSymbol }))
    ).catch(() => false),
    new Promise<boolean>((resolve) => { newsTimer = setTimeout(() => resolve(false), 5_500); }),
  ]).finally(() => { if (newsTimer) clearTimeout(newsTimer); });
  const [didSyncNews, mechScan] = await Promise.all([
    newsWithCap,
    runLiveAutoPilotCycle(db, { executeTrades: false, maxOpenPositions: 5, preloadedQuotes: quotes }),
  ]);
  if (!didSyncNews) emit("news_macro_cached", "Actus & Macro en cache (< 8 min ou cap latence 5.5s).", 42);

  const top10 = mechScan.signals.slice(0, 10);
  const [orderBooks, squeezeBySym] = await Promise.all([
    hydrateTopCandidatesContext(db, top10, emit),
    fetchSqueezeMetricsBatch(top10),
  ]);

  const sigBySym = new Map(mechScan.signals.map((s) => [s.symbol.toUpperCase(), s]));
  const mechLock = applyMechanicalProfitLocks({ db, now, regime: mechScan.regime, sigBySym });
  const actionsExecuted = [...mechLock.actionsExecuted];
  let ordersExecuted = mechLock.ordersExecuted;

  // F1 — Deterministic Black-Swan News & 15m Rolling Flash-Crash Shield
  const btcReturn15m = sigBySym.get("BTC")?.return15mPct ?? 0;
  const assetReturns15m = new Map(mechScan.signals.map((s) => [s.symbol.toUpperCase(), s.return15mPct ?? 0]));
  const blackSwanShock = assessBlackSwanShock({
    db, btcReturn15mPct: btcReturn15m, assetReturns15m,
    heldSymbols: getPaperPortfolioProjection(db).positions.map((p) => p.symbol),
  });
  if (blackSwanShock.severity !== "NONE") actionsExecuted.push(blackSwanShock.detail);

  // Dual-speed online learning: evaluate matured 60m labels & re-train Self-Tuning Dual-Head ML + Bandit
  const newlyEval = evaluateMaturedMlExperiences(db, 60);
  const mlModel = trainOnlineMlModel(db);
  if (newlyEval > 0) {
    emit("ml_train", `Online ML v5 + Bandit ré-entraînés : ${newlyEval} obs évaluées (${mlModel.promotionStatus}, bras ${mlModel.bandit?.recommendedArm ?? "AUTO"}).`, 63);
  }

  const fngRow = db
    .prepare("SELECT value FROM crypto_macro_snapshots WHERE series_id = 'CRYPTO_FEAR_GREED' ORDER BY observed_at DESC LIMIT 1")
    .get() as { value: number } | undefined;
  const currentFearGreed = fngRow?.value ?? 50;
  const getFeatures = createCanonicalMlFeatureResolver({
    db, orderBooks, dispersionPct: mechScan.dispersionPct, btcChange24hPct: mechScan.btcChange24hPct, currentFearGreed,
  });

  // Cross-Sectional Alpha Ranking (Idiosyncratic Alpha + ΔOI/Funding Squeeze Fuel) + Convexity Accelerator
  const rankedSignals = rankAlphaCandidates({ signals: mechScan.signals, btcChange24hPct: mechScan.btcChange24hPct, mlModel, getFeatures, squeezeBySym }).map((r) => r.signal);
  for (const rs of rankedSignals) sigBySym.set(rs.symbol.toUpperCase(), rs);

  if (blackSwanShock.severity === "NONE") {
    const convexRes = runConvexityAccelerator({
      db, regime: mechScan.regime, btcChange24hPct: mechScan.btcChange24hPct, rankedSignals, sigBySym, mlModel, getFeatures,
    });
    ordersExecuted += convexRes.ordersExecuted;
    actionsExecuted.push(...convexRes.actionsExecuted);
  }

  const projForAi = getPaperPortfolioProjection(db);
  const { prompt, sha256, stats } = buildOptimizedAiDossier({
    db, portfolio: projForAi, regime: mechScan.regime, dispersionPct: mechScan.dispersionPct,
    btcChange24hPct: mechScan.btcChange24hPct, signals: rankedSignals, orderBooks, sectorPerf24h, mlModel,
  });

  emit("dossier_ready", `Dossier IA prêt (${stats.candidatesAnalyzed} leaders / ${quotes.length} cryptos, ${stats.orderbooksFetched} carnets)...`, 66);

  const cfgModel = db.prepare("SELECT value FROM crypto_config WHERE key = 'codex_model'").get() as { value: string } | undefined;
  const brainChain = options.brainChain ?? new TradingBrainChain();
  const { output: aiOut, brainUsed } = await brainChain.execute(options.preferredBrain ?? "AUTO", {
    prompt, portfolio: projForAi, regime: mechScan.regime, dispersionPct: mechScan.dispersionPct,
    btcChange24hPct: mechScan.btcChange24hPct, signals: rankedSignals, mlModel, codexModel: cfgModel?.value, emit,
  });
  const posDirBySym = new Map(projForAi.positions.map((p) => [p.symbol.toUpperCase(), p.direction]));
  for (const d of aiOut.decisions) {
    const dir = posDirBySym.get(d.symbol.toUpperCase());
    if (dir === "LONG" && d.action === "COVER") d.action = "SELL";
    if (dir === "SHORT" && d.action === "SELL") d.action = "COVER";
  }

  emit("execute", `Validation Garde-Fous Quant, Diversification & Kelly (${brainUsed})...`, 92);

  const execRes = executeValidatedDecisions({
    db, aiOut, brainUsed, sigBySym, orderBooks, mlModel, currentFearGreed,
    btcChange24hPct: mechScan.btcChange24hPct, blackSwanShock, getFeatures,
  });
  ordersExecuted += execRes.ordersExecuted;
  actionsExecuted.push(...execRes.actionsExecuted);
  if (actionsExecuted.length === 0) {
    actionsExecuted.push(`Cerveau ${brainUsed} : discipline respectée, aucun ordre forcé sur ce cycle.`);
  }

  // Record 18 multi-asset ML observations stamped with canonical cycle timestamp (leak-free timestamp-block CV)
  recordCycleMlExperiences({
    db, topCandidates: rankedSignals.slice(0, 18), aiOut, postProj: getPaperPortfolioProjection(db),
    brainUsed, mlModel, getFeatures, createdAt: now,
  });

  const finalProj = getPaperPortfolioProjection(db, { persistHwm: true });
  recordLiveEquitySnapshot(db, finalProj, aiOut.regime_assessment);
  const profitUsd = Number((finalProj.totalEquityUsd - finalProj.initialVirtualEquityUsd).toFixed(2));
  const profitPct = finalProj.initialVirtualEquityUsd > 0 ? Number(((profitUsd / finalProj.initialVirtualEquityUsd) * 100).toFixed(2)) : 0;

  // Post-execution plain-French Nova explanation (intent + what went well + what went wrong/blocked)
  const novaLine = buildPostExecutionNovaSummary({
    universeScannedCount: quotes.length,
    deepScannedCount: mechScan.signals.length,
    aiOut, actionsExecuted, ordersExecuted, portfolio: finalProj, blackSwanShock, mlModel,
    socialMoodLabel: loadCachedSocialMoodSnapshot(db)?.summary.moodLabel,
  });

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
