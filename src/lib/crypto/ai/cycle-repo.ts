import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { PaperPortfolioProjection } from "../execution/paper-engine";
import { MlFeatureVector, OnlineMlModelSummary, recordMlExperience } from "../quant/online-ml";
import { AutonomousDecisionOutput } from "./brains/types";
import type { OrderBookMicro } from "./brains/types";
import { assessPreTradeExecutionCost } from "../quant/execution-cost-guard";
import type { MarketReplayPlan } from "../quant/ml/opportunity-replay";

/**
 * Repository Pattern: persists autonomous cycle reports, ML observation rows,
 * and loads serialized cycle/equity/ML projections for API routes.
 */
export function recordCycleMlExperiences(params: {
  db: Database.Database;
  topCandidates: IntradayBreakoutSignal[];
  aiOut: AutonomousDecisionOutput;
  postProj: PaperPortfolioProjection;
  brainUsed: string;
  mlModel: OnlineMlModelSummary;
  getFeatures: (sig: IntradayBreakoutSignal) => MlFeatureVector;
  createdAt?: string;
  replay?: {
    cycleStartedAt: string;
    before: PaperPortfolioProjection;
    orderBooks: Map<string, OrderBookMicro>;
    blockReasons: Map<string, string>;
    marketRegime: AutonomousDecisionOutput["regime_assessment"];
  };
}): void {
  const { db, topCandidates, aiOut, postProj, brainUsed, mlModel, getFeatures, createdAt, replay } = params;
  const decBySym = new Map(aiOut.decisions.map((d) => [d.symbol.toUpperCase(), d.action]));
  const posDirBySym = new Map(postProj.positions.map((p) => [p.symbol.toUpperCase(), p.direction]));
  const before = new Map(replay?.before.positions.map((p) => [p.assetKey, p]));
  const after = new Map(postProj.positions.map((p) => [p.assetKey, p]));
  type Order = { id: number; asset_key: string; side: "BUY" | "SHORT" | "SELL" | "COVER" };
  const orders = (replay || createdAt ? db.prepare(
    "SELECT id, asset_key, side FROM paper_orders WHERE status='FILLED' AND created_at>=? ORDER BY id"
  ).all(replay?.cycleStartedAt ?? createdAt) : []) as Order[];
  const latest = new Map(orders.map((order) => [order.asset_key, order]));

  withCryptoTransaction(db, () => {
    for (const s of topCandidates) {
      if (replay && (s.hasCompleteHistory === false || s.quoteVolume24hUsd < 1_000_000)) continue;
      const feat = getFeatures(s);
      const intent = decBySym.get(s.symbol.toUpperCase()) ?? "SKIP";
      const matchingOrder = replay ? latest.get(s.assetKey) : orders.findLast((order) => order.asset_key === s.assetKey && order.side === intent);
      const previousPosition = before.get(s.assetKey);
      const openPosition = after.get(s.assetKey);
      const act = replay ? matchingOrder?.side ?? (openPosition ? "HOLD" : "SKIP") : intent;
      const posDir = openPosition?.direction ?? previousPosition?.direction ?? posDirBySym.get(s.symbol.toUpperCase());
      const sideForPred: "LONG" | "SHORT" = act === "SHORT" || (act === "HOLD" && posDir === "SHORT") ? "SHORT" : "LONG";
      const candidateProbs = mlModel.predictCandidateProbs?.(feat);
      const costFor = (side: "LONG" | "SHORT") => assessPreTradeExecutionCost({ signal: s, side,
        orderBook: replay?.orderBooks.get(s.binanceSymbol), fundingPct: feat.fundingPct, mlActive: false, expectedRawReturnPct: 0 });
      const longCost = replay ? costFor("LONG") : null;
      const shortCost = replay ? costFor("SHORT") : null;
      const positioned = act === "SELL" || act === "COVER" ? previousPosition : act === "HOLD" ? openPosition : undefined;
      const replayPlan: MarketReplayPlan | undefined = replay && longCost && shortCost ? {
        binanceSymbol: s.binanceSymbol, intendedAction: intent, blockReason: replay.blockReasons.get(s.symbol.toUpperCase()),
        longOmissionReason: replay.marketRegime === "DEFENSIVE_CASH" ? "régime défensif"
          : postProj.positions.length >= 5 ? "portefeuille complet" : undefined,
        shortOmissionReason: postProj.positions.length >= 5 ? "portefeuille complet" : undefined,
        long: { stopUsd: s.chandelierStop4h, costPct: longCost.estimatedRoundTripCostPct,
          signaled: longCost.allowed && !s.isChopShieldActive && s.action === "BUY_BREAKOUT" },
        short: { stopUsd: s.chandelierShortStop4h, costPct: shortCost.estimatedRoundTripCostPct,
          signaled: shortCost.allowed && !s.isChopShieldActive && s.action === "SHORT_BREAKDOWN" },
        positionSide: positioned?.direction, positionStopUsd: positioned?.stopLossUsd ?? undefined,
      } : undefined;
      const observation = { ...feat, _observationKind: "DECISION_INTENT", _executionStatus: matchingOrder ? "FILLED" : "NOT_EXECUTED",
        _executionOrderId: matchingOrder?.id, _modelRecipe: mlModel.modelVersion, _promotionStatus: mlModel.promotionStatus,
        _replayPlan: replayPlan,
        _candidateProbs: candidateProbs, _candidateExpectedReturn: mlModel.predictCandidateExpectedReturn?.(feat, sideForPred),
        _operationalProb: mlModel.predictWinProb(feat, sideForPred) };
      recordMlExperience(db, {
        assetKey: s.assetKey,
        symbol: s.symbol,
        decisionAction: act,
        positionDirection: posDir,
        brainUsed,
        entryPriceUsd: s.priceUsd,
        features: observation,
        predictedProb: candidateProbs ? sideForPred === "SHORT" ? candidateProbs.pShort : candidateProbs.pLong : mlModel.predictWinProb(feat, sideForPred),
        createdAt,
      });
    }
  });
}

export function insertAiAgentCycle(
  db: Database.Database,
  params: {
    now: string;
    brainUsed: string;
    aiOut: AutonomousDecisionOutput;
    mascotLineOverride?: string;
    dispersionPct: number;
    sha256: string;
    actionsExecuted: string[];
    ordersExecuted: number;
    equityBefore: number;
    equityAfter: number;
    profitUsd: number;
    profitPct: number;
  }
): number {
  return withCryptoTransaction(db, () => {
    const r = db
      .prepare(
        `INSERT INTO paper_ai_agent_cycles
         (run_at, brain_used, regime, dispersion_pct, context_sha256, market_thesis, self_critique,
          decisions_json, actions_json, orders_executed, equity_before_usd, equity_after_usd, profit_usd, profit_pct, mascot_line)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.now,
        params.brainUsed,
        params.aiOut.regime_assessment,
        params.dispersionPct,
        params.sha256,
        `${params.aiOut.market_thesis}\n[Secteurs] ${params.aiOut.sector_rotation_view}`,
        params.aiOut.self_critique,
        JSON.stringify(params.aiOut.decisions),
        JSON.stringify(params.actionsExecuted),
        params.ordersExecuted,
        params.equityBefore,
        params.equityAfter,
        params.profitUsd,
        params.profitPct,
        params.mascotLineOverride ?? params.aiOut.mascot_one_liner
      );
    return Number(r.lastInsertRowid);
  });
}

export function loadRecentAiCycles(db: Database.Database, limit = 15) {
  return db
    .prepare("SELECT * FROM paper_ai_agent_cycles ORDER BY id DESC LIMIT ?")
    .all(limit)
    .map((r: unknown) => {
      const row = r as Record<string, unknown>;
      return {
        ...row,
        decisions: typeof row.decisions_json === "string" ? JSON.parse(row.decisions_json) : [],
        actions: typeof row.actions_json === "string" ? JSON.parse(row.actions_json) : [],
      };
    });
}

export function serializeMlSummary(ml: OnlineMlModelSummary) {
  return {
    modelVersion: ml.modelVersion,
    promotionStatus: ml.promotionStatus,
    promotionReason: ml.promotionReason,
    oosMetrics: ml.oosMetrics,
    bandit: ml.bandit ?? null,
    ensemble: ml.ensemble ?? null,
    drift: ml.drift ?? null,
    metaParams: ml.metaParams ?? null,
    candidateDiagnostics: ml.candidateDiagnostics ?? null,
    trainedSamples: ml.trainedSamples,
    replayProgress: ml.replayProgress ?? null,
    totalRecorded: ml.totalRecorded,
    liveAccuracyPct: ml.liveAccuracyPct,
    mistakesCount: ml.mistakesCount,
    featureWeights: ml.featureWeights,
    recentMistakes: ml.recentMistakes,
  };
}

export function loadEquityHistorySinceReset(db: Database.Database, limit = 120) {
  const resetRow = db
    .prepare(
      `SELECT MAX(created_at) AS since_at FROM paper_ledger_entries
       WHERE entry_type IN ('INITIAL_VIRTUAL_SEED', 'PAPER_RESET')`
    )
    .get() as { since_at: string | null };
  const sinceAt = resetRow?.since_at ?? "1970-01-01T00:00:00.000Z";
  return db
    .prepare(
      `SELECT recorded_at AS recordedAt, total_equity_usd AS totalEquityUsd,
              profit_usd AS profitUsd, profit_pct AS profitPct, market_regime AS regime
       FROM paper_equity_history
       WHERE recorded_at >= ?
       ORDER BY id DESC LIMIT ?`
    )
    .all(sinceAt, limit)
    .reverse();
}
