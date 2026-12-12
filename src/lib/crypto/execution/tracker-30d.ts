import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { PaperPortfolioProjection } from "./paper-engine";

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
  verdict: "EN_VALIDATION_30J" | "PRET_POUR_PASSAGE_REEL" | "AJUSTEMENT_REQUIS";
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
  const firstEntry = db
    .prepare("SELECT MIN(created_at) AS first_at FROM paper_ledger_entries")
    .get() as { first_at: string | null };
  const startedAt = firstEntry.first_at ?? new Date().toISOString();
  const daysElapsed = Math.max(1, Math.min(30, Math.ceil((Date.now() - new Date(startedAt).getTime()) / 86_400_000)));
  const totalCycles = (db.prepare("SELECT COUNT(*) AS c FROM paper_autopilot_logs").get() as { c: number }).c;
  const totalTrades = (db.prepare("SELECT COUNT(*) AS c FROM paper_orders WHERE status = 'FILLED'").get() as { c: number }).c;

  const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));
  const profitPct =
    proj.initialVirtualEquityUsd > 0 ? Number(((profitUsd / proj.initialVirtualEquityUsd) * 100).toFixed(2)) : 0;

  const minEqRow = db.prepare("SELECT MIN(profit_pct) AS min_p FROM paper_equity_history").get() as { min_p: number | null };
  const maxDrawdownPct = Number(Math.min(0, proj.drawdownFromInitialPct, minEqRow.min_p ?? 0).toFixed(2));

  const checks = [
    { label: "Durée d'observation live ≥ 30 jours", passed: daysElapsed >= 30, detail: `Jour ${daysElapsed} / 30` },
    { label: "Nombre de trades simulés ≥ 15", passed: totalTrades >= 15, detail: `${totalTrades} / 15 ordres exécutés` },
    {
      label: "Profit net positif après frais & slippage",
      passed: profitUsd > 0,
      detail: `${profitUsd >= 0 ? "+" : ""}${profitUsd.toFixed(2)} $ (${profitPct >= 0 ? "+" : ""}${profitPct.toFixed(2)} %)`,
    },
    { label: "Drawdown maîtrisé (> −30 %)", passed: maxDrawdownPct > -30, detail: `${maxDrawdownPct.toFixed(1)} %` },
    {
      label: "Intégrité comptable partie double",
      passed: proj.invariantBalanced,
      detail: proj.invariantBalanced ? "Équilibré au micro-dollar" : "Erreur comptable",
    },
  ];

  const verdict: Operational30DayTracker["verdict"] = checks.every((c) => c.passed)
    ? "PRET_POUR_PASSAGE_REEL"
    : maxDrawdownPct <= -30
    ? "AJUSTEMENT_REQUIS"
    : "EN_VALIDATION_30J";

  return {
    startedAt,
    daysElapsed,
    targetDays: 30,
    progressPct: Math.min(100, Math.round((daysElapsed / 30) * 100)),
    totalCyclesRun: totalCycles,
    totalTrades,
    profitUsd,
    profitPct,
    maxDrawdownPct,
    readinessChecks: checks,
    verdict,
  };
}
