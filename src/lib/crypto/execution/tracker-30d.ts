import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { PaperPortfolioProjection } from "./paper-engine";
import { computeEquityMetrics, getSimulationStart } from "../quant/equity-metrics";
import { computeRealizedTradeMetrics } from "./realized-metrics";

export interface Operational30DayTracker {
  startedAt: string;
  daysElapsed: number;
  targetDays: number;
  progressPct: number;
  totalCyclesRun: number;
  totalTrades: number;
  profitUsd: number;
  profitPct: number;
  maxDrawdownPct: number;
  readinessChecks: Array<{ label: string; passed: boolean; detail: string }>;
  verdict: "EN_VALIDATION_30J" | "VALIDATION_SIMULATION_OK" | "AJUSTEMENT_REQUIS";
  verdictReason: string;
}

export function recordLiveEquitySnapshot(
  db: Database.Database,
  proj: PaperPortfolioProjection,
  regime: string
): void {
  const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));
  const profitPct =
    proj.initialVirtualEquityUsd > 0 ? Number(((profitUsd / proj.initialVirtualEquityUsd) * 100).toFixed(2)) : 0;
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO paper_equity_history
       (recorded_at, total_equity_usd, cash_usd, positions_value_usd, profit_usd, profit_pct, open_positions_count, market_regime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      new Date().toISOString(),
      proj.totalEquityUsd,
      proj.cashUsd,
      proj.positionsValueUsd,
      profitUsd,
      profitPct,
      proj.positions.length,
      regime
    );
  });
}

export function compute30DayOperationalTracker(
  db: Database.Database,
  proj: PaperPortfolioProjection
): Operational30DayTracker {
  const startedAt = getSimulationStart(db);
  const elapsedDays = Math.max(0, (Date.now() - new Date(startedAt).getTime()) / 86_400_000);
  const daysElapsed = Math.floor(elapsedDays);
  const totalCycles = (db.prepare(`SELECT COUNT(*) AS c FROM (
    SELECT run_at FROM paper_ai_agent_cycles WHERE run_at >= ?
    UNION SELECT run_at FROM paper_autopilot_logs WHERE run_at >= ?
  )`).get(startedAt, startedAt) as { c: number }).c;
  const trades = computeRealizedTradeMetrics(db, startedAt);
  const totalTrades = trades.totalFilledOrders;

  const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));
  const profitPct =
    proj.initialVirtualEquityUsd > 0 ? Number(((profitUsd / proj.initialVirtualEquityUsd) * 100).toFixed(2)) : 0;

  const equity = computeEquityMetrics(db, startedAt, proj.initialVirtualEquityUsd, proj.totalEquityUsd);
  const maxDrawdownPct = Math.min(equity.maxDrawdownPct, proj.drawdownFromInitialPct);

  const checks = [
    { label: "Durée d'observation live ≥ 30 jours", passed: daysElapsed >= 30, detail: `Jour ${daysElapsed} / 30` },
    { label: "Positions simulées clôturées ≥ 15", passed: trades.closedTrades >= 15, detail: `${trades.closedTrades} / 15 positions (${totalTrades} ordres)` },
    {
      label: "Profit net positif après frais & slippage",
      passed: profitUsd > 0,
      detail: `${profitUsd >= 0 ? "+" : ""}${profitUsd.toFixed(2)} $ (${profitPct >= 0 ? "+" : ""}${profitPct.toFixed(2)} %)`,
    },
    { label: "Drawdown maîtrisé (> −30 %)", passed: maxDrawdownPct > -30, detail: `${maxDrawdownPct.toFixed(1)} %` },
    {
      label: "Intégrité comptable partie double",
      passed: proj.invariantBalanced && trades.accountingComplete,
      detail: proj.invariantBalanced && trades.accountingComplete ? "Équilibré au micro-dollar" : "Comptabilité incomplète ou déséquilibrée",
    },
  ];

  const verdict: Operational30DayTracker["verdict"] = checks.every((c) => c.passed)
    ? "VALIDATION_SIMULATION_OK"
    : maxDrawdownPct <= -15 || (trades.closedTrades >= 15 && profitUsd < 0 && (trades.profitFactor ?? 1) < 1)
    ? "AJUSTEMENT_REQUIS"
    : "EN_VALIDATION_30J";
  const verdictReason = verdict === "VALIDATION_SIMULATION_OK"
    ? "OBSERVATION SIMULÉE VALIDÉE — revue de stratégie requise"
    : verdict === "AJUSTEMENT_REQUIS"
    ? maxDrawdownPct <= -30
      ? "AJUSTEMENT REQUIS (drawdown ≥ 30 %)"
      : maxDrawdownPct <= -15
      ? `AJUSTEMENT REQUIS (drawdown ${maxDrawdownPct.toFixed(1)} % ≤ −15 % — mode récupération actif)`
      : `AJUSTEMENT REQUIS (Profit Factor ${(trades.profitFactor ?? 0).toFixed(2)}× < 1 sur ${trades.closedTrades} clôtures)`
    : "EN COURS DE VALIDATION LIVE (30 jours)";

  return {
    startedAt,
    daysElapsed,
    targetDays: 30,
    progressPct: Math.min(100, Math.floor((elapsedDays / 30) * 100)),
    totalCyclesRun: totalCycles,
    totalTrades,
    profitUsd,
    profitPct,
    maxDrawdownPct,
    readinessChecks: checks,
    verdict,
    verdictReason,
  };
}
