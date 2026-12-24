import Database from "better-sqlite3";
import { PaperPortfolioProjection } from "../execution/paper-engine";
import { computeRealizedTradeMetrics } from "../execution/realized-metrics";
import { computeEquityMetrics, getSimulationStart } from "./equity-metrics";
import { getAssetSector } from "./asset-sectors";

export interface LiveQuantPortfolioMetrics {
  observations: number;
  totalFilledOrders: number;
  closedTrades: number;
  closedWins: number;
  closedLosses: number;
  realizedNetPnlUsd: number;
  closedNetPnlUsd: number;
  accountingComplete: boolean;
  unmatchedFills: number;
  feeDragPct: number;
  maxDrawdownPct: number;
  sharpeProxy: number | null;
  sortinoProxy: number | null;
  returnPeriods: number;
  returnPeriodMinutes: number;
  missingReturnPeriods: number;
  maxObservationGapMinutes: number;
  winRateRealizedPct: number | null;
  profitFactor: number | null;
  profitFactorNoLosses: boolean;
  sectorConcentration: Record<string, number>;
  shadowSavedCount: number;
  shadowSavedReturnPct: number;
  shadowMissedCount: number;
  shadowMissedReturnPct: number;
  shadowNetCounterfactualPct: number;
}

export function checkSectorDiversification(
  positions: PaperPortfolioProjection["positions"], candidateSymbol: string, maxPerSector = 2
): { allowed: boolean; sector: string; countInSector: number; reason?: string } {
  const sector = getAssetSector(candidateSymbol);
  const countInSector = positions.filter((p) => getAssetSector(p.symbol) === sector).length;
  return countInSector >= maxPerSector
    ? { allowed: false, sector, countInSector, reason: `[Diversification Secteur] ${candidateSymbol.toUpperCase()} refusé : max ${maxPerSector} positions dans le secteur ${sector} déjà atteint.` }
    : { allowed: true, sector, countInSector };
}

export function passesTurnoverHysteresis(params: {
  mlActive: boolean; expectedNetReturnPct: number; probEdge: number; minNetEdgePct?: number;
}): { passed: boolean; reason?: string } {
  if (!params.mlActive) return { passed: true };
  const threshold = params.minNetEdgePct ?? -0.15;
  if (params.expectedNetReturnPct < threshold && params.probEdge < 0.15) {
    return { passed: false, reason: `[Hystérésis Anti-Churn] Espérance nette E[r] (${params.expectedNetReturnPct.toFixed(2)}%) et edge (${(params.probEdge * 100).toFixed(0)}%) insuffisants face aux frais.` };
  }
  return { passed: true };
}

/** Realized metrics come exclusively from executed ledger lifecycles. Shadow figures remain
 * explicitly unweighted hypothetical signal returns, not portfolio profit or avoided dollars.
 */
export function computeLiveQuantMetrics(db: Database.Database, proj: PaperPortfolioProjection): LiveQuantPortfolioMetrics {
  const sinceAt = getSimulationStart(db);
  const equity = computeEquityMetrics(db, sinceAt, proj.initialVirtualEquityUsd, proj.totalEquityUsd);
  const realized = computeRealizedTradeMetrics(db, sinceAt);
  const blocked = db.prepare(`SELECT brain_used, realized_return_pct FROM paper_ml_experiences
    WHERE created_at >= ? AND evaluated_at IS NOT NULL AND brain_used LIKE '%:SHADOW_BLOCKED_%'
      AND CASE WHEN json_valid(features_json) THEN json_type(features_json, '$._replayResult') IS NULL ELSE 1 END
    ORDER BY created_at, id`).all(sinceAt) as Array<{ brain_used: string; realized_return_pct: number }>;
  let shadowSavedCount = 0;
  let shadowMissedCount = 0;
  let shadowSavedReturnPct = 0;
  let shadowMissedReturnPct = 0;
  for (const row of blocked) {
    if (!Number.isFinite(row.realized_return_pct)) continue;
    const net = (row.brain_used.includes("SHADOW_BLOCKED_SHORT") ? -row.realized_return_pct : row.realized_return_pct) - 0.35;
    if (net < 0) { shadowSavedCount++; shadowSavedReturnPct -= net; }
    else if (net > 0) { shadowMissedCount++; shadowMissedReturnPct += net; }
  }
  // Modern replay labels already include slippage, stop and round-trip costs.
  const replayBlocked = db.prepare(`SELECT CASE json_extract(features_json,'$._replayPlan.intendedAction')
    WHEN 'BUY' THEN json_extract(features_json,'$._replayResult.long')
    WHEN 'SHORT' THEN json_extract(features_json,'$._replayResult.short') END AS net
    FROM paper_ml_experiences WHERE created_at>=? AND evaluated_at IS NOT NULL AND decision_action='SKIP'
    AND CASE WHEN json_valid(features_json) THEN json_extract(features_json,'$._replayPlan.blockReason') IS NOT NULL
      AND json_type(features_json,'$._replayResult')='object' ELSE 0 END`).all(sinceAt) as Array<{net:number|null}>;
  for(const {net} of replayBlocked) {
    if(net===null||!Number.isFinite(net)) continue;
    if(net<0){shadowSavedCount++;shadowSavedReturnPct-=net;}
    else if(net>0){shadowMissedCount++;shadowMissedReturnPct+=net;}
  }
  const sectorConcentration: Record<string, number> = {};
  for (const pos of proj.positions) {
    const sector = getAssetSector(pos.symbol);
    sectorConcentration[sector] = (sectorConcentration[sector] ?? 0) + 1;
  }
  return {
    ...equity, ...realized,
    maxDrawdownPct: Math.min(equity.maxDrawdownPct, proj.drawdownFromInitialPct),
    feeDragPct: proj.initialVirtualEquityUsd > 0 ? Number((proj.totalFeesUsd / proj.initialVirtualEquityUsd * 100).toFixed(2)) : 0,
    sectorConcentration, shadowSavedCount, shadowMissedCount,
    shadowSavedReturnPct: Number(shadowSavedReturnPct.toFixed(2)),
    shadowMissedReturnPct: Number(shadowMissedReturnPct.toFixed(2)),
    shadowNetCounterfactualPct: Number((shadowSavedReturnPct - shadowMissedReturnPct).toFixed(2)),
  };
}
