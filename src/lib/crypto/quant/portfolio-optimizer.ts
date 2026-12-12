import Database from "better-sqlite3";
import { CryptoSector, DEFAULT_CRYPTO_WATCHLIST } from "../db/schema";
import { PaperPortfolioProjection } from "../execution/paper-engine";

const SECTOR_LOOKUP = new Map<string, CryptoSector>(
  DEFAULT_CRYPTO_WATCHLIST.map((w) => [w.symbol.toUpperCase(), w.sector])
);

export interface LiveQuantPortfolioMetrics {
  observations: number;
  totalFilledOrders: number;
  feeDragPct: number;
  maxDrawdownPct: number;
  sharpeProxy: number | null;
  sortinoProxy: number | null;
  winRateRealizedPct: number | null;
  profitFactor: number | null;
  sectorConcentration: Record<string, number>;
  shadowSavedCount: number;
  shadowSavedReturnPct: number;
}

/**
 * Sector Concentration Guard: prevents 3x correlated bets in the exact same crypto sector
 * (e.g., 3 Meme coins or 3 L1s simultaneously). Max 2 positions per sector.
 */
export function checkSectorDiversification(
  positions: PaperPortfolioProjection["positions"],
  candidateSymbol: string,
  maxPerSector = 2
): { allowed: boolean; sector: string; countInSector: number; reason?: string } {
  const sector = SECTOR_LOOKUP.get(candidateSymbol.toUpperCase()) ?? "OTHER";
  let countInSector = 0;
  for (const p of positions) {
    const s = SECTOR_LOOKUP.get(p.symbol.toUpperCase()) ?? "OTHER";
    if (s === sector) countInSector++;
  }
  if (countInSector >= maxPerSector) {
    return {
      allowed: false,
      sector,
      countInSector,
      reason: `[Diversification Secteur] Max ${maxPerSector} positions dans le secteur ${sector} déjà atteint.`,
    };
  }
  return { allowed: true, sector, countInSector };
}

/**
 * Anti-Churn Turnover Hysteresis Filter:
 * Rejects marginal entries whose expected net return does not clear round-trip friction + uncertainty margin.
 */
export function passesTurnoverHysteresis(params: {
  mlActive: boolean;
  expectedNetReturnPct: number;
  probEdge: number;
  minNetEdgePct?: number;
}): { passed: boolean; reason?: string } {
  if (!params.mlActive) return { passed: true };
  const threshold = params.minNetEdgePct ?? -0.15;
  if (params.expectedNetReturnPct < threshold && params.probEdge < 0.15) {
    return {
      passed: false,
      reason: `[Hystérésis Anti-Churn] Espérance nette E[r] (${params.expectedNetReturnPct.toFixed(2)}%) et edge (${(params.probEdge * 100).toFixed(0)}%) insuffisants face aux frais.`,
    };
  }
  return { passed: true };
}

/**
 * Computes institutional live portfolio analytics on the fixed-cadence equity series
 * (cash periods included — zero naive trade annualization!) + Counterfactual Guard savings.
 */
export function computeLiveQuantMetrics(
  db: Database.Database,
  proj: PaperPortfolioProjection
): LiveQuantPortfolioMetrics {
  const resetRow = db
    .prepare(
      `SELECT MAX(created_at) AS since_at FROM paper_ledger_entries
       WHERE entry_type IN ('INITIAL_VIRTUAL_SEED', 'PAPER_RESET')`
    )
    .get() as { since_at: string | null };
  const sinceAt = resetRow?.since_at ?? "1970-01-01T00:00:00.000Z";

  const eqRows = db
    .prepare(
      `SELECT total_equity_usd AS eq FROM paper_equity_history
       WHERE recorded_at >= ? ORDER BY id ASC LIMIT 600`
    )
    .all(sinceAt) as Array<{ eq: number }>;

  const orderCount = (
    db.prepare("SELECT COUNT(*) AS c FROM paper_orders WHERE status = 'FILLED' AND created_at >= ?").get(sinceAt) as {
      c: number;
    }
  ).c;

  // Step-to-step returns on equity curve
  const rets: number[] = [];
  let peak = proj.initialVirtualEquityUsd;
  let maxDd = 0;
  for (let i = 0; i < eqRows.length; i++) {
    const eq = eqRows[i].eq;
    if (eq > peak) peak = eq;
    if (peak > 0) {
      const dd = ((eq - peak) / peak) * 100;
      if (dd < maxDd) maxDd = dd;
    }
    if (i > 0 && eqRows[i - 1].eq > 0) {
      rets.push((eq - eqRows[i - 1].eq) / eqRows[i - 1].eq);
    }
  }

  let sharpeProxy: number | null = null;
  let sortinoProxy: number | null = null;
  if (rets.length >= 6) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
    const std = Math.sqrt(variance);
    const downVar = rets.reduce((a, r) => a + (r < 0 ? r * r : 0), 0) / rets.length;
    const downStd = Math.sqrt(downVar);
    // Non-annualized per-period t-stat / Sharpe ratio scaled gently by sqrt(N) cap (honest for short live horizons)
    const scale = Math.sqrt(Math.min(96, rets.length));
    if (std > 1e-7) sharpeProxy = Number(((mean / std) * scale).toFixed(2));
    if (downStd > 1e-7) sortinoProxy = Number(((mean / downStd) * scale).toFixed(2));
  }

  // Realized outcome win rate & profit factor from evaluated directional ML trades
  const evalTrades = db
    .prepare(
      `SELECT decision_action, realized_return_pct, mistake_type
       FROM paper_ml_experiences
       WHERE evaluated_at IS NOT NULL AND decision_action IN ('BUY', 'SHORT')
       ORDER BY id DESC LIMIT 200`
    )
    .all() as Array<{ decision_action: string; realized_return_pct: number; mistake_type: string | null }>;

  let grossWin = 0;
  let grossLoss = 0;
  let wins = 0;
  for (const t of evalTrades) {
    const net = (t.decision_action === "SHORT" ? -t.realized_return_pct : t.realized_return_pct) - 0.35;
    if (net > 0) {
      wins++;
      grossWin += net;
    } else {
      grossLoss += Math.abs(net);
    }
  }

  // Counterfactual savings from SHADOW_BLOCKED_SHORT / SHADOW_BLOCKED_LONG rows
  const blockedRows = db
    .prepare(
      `SELECT brain_used, realized_return_pct
       FROM paper_ml_experiences
       WHERE evaluated_at IS NOT NULL AND brain_used LIKE '%:SHADOW_BLOCKED_%'
       ORDER BY id DESC LIMIT 100`
    )
    .all() as Array<{ brain_used: string; realized_return_pct: number }>;

  let shadowSavedCount = 0;
  let shadowSavedReturnPct = 0;
  for (const b of blockedRows) {
    const isShortBlock = b.brain_used.includes("SHADOW_BLOCKED_SHORT");
    const hypNet = (isShortBlock ? -b.realized_return_pct : b.realized_return_pct) - 0.35;
    if (hypNet < 0) {
      shadowSavedCount++;
      shadowSavedReturnPct += Math.abs(hypNet);
    }
  }

  const sectorConcentration: Record<string, number> = {};
  for (const p of proj.positions) {
    const sec = SECTOR_LOOKUP.get(p.symbol.toUpperCase()) ?? "OTHER";
    sectorConcentration[sec] = (sectorConcentration[sec] ?? 0) + 1;
  }

  const feeDragPct =
    proj.initialVirtualEquityUsd > 0
      ? Number(((proj.totalFeesUsd / proj.initialVirtualEquityUsd) * 100).toFixed(2))
      : 0;

  return {
    observations: eqRows.length,
    totalFilledOrders: orderCount,
    feeDragPct,
    maxDrawdownPct: Number(Math.min(maxDd, proj.drawdownFromInitialPct).toFixed(2)),
    sharpeProxy,
    sortinoProxy,
    winRateRealizedPct: evalTrades.length >= 3 ? Number(((wins / evalTrades.length) * 100).toFixed(1)) : null,
    profitFactor: grossLoss > 0.01 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 9.99 : null,
    sectorConcentration,
    shadowSavedCount,
    shadowSavedReturnPct: Number(shadowSavedReturnPct.toFixed(2)),
  };
}
