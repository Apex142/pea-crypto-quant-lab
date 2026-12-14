import { afterEach, describe, expect, it, vi } from "vitest";
import { openCryptoDatabase } from "../src/lib/crypto/db/client";
import { executePaperOrder, getPaperPortfolioProjection, resetPaperPortfolio } from "../src/lib/crypto/execution/paper-engine";
import { computeRealizedTradeMetrics } from "../src/lib/crypto/execution/realized-metrics";
import { compute30DayOperationalTracker, recordLiveEquitySnapshot } from "../src/lib/crypto/execution/tracker-30d";
import { computeEquityMetrics, getSimulationStart } from "../src/lib/crypto/quant/equity-metrics";
import { checkSectorDiversification, computeLiveQuantMetrics } from "../src/lib/crypto/quant/portfolio-optimizer";
import { buildPostExecutionNovaSummary } from "../src/lib/crypto/ai/nova-narrator";

afterEach(() => vi.useRealTimers());

function fixture() {
  const db = openCryptoDatabase(":memory:");
  resetPaperPortfolio(db, 100);
  db.prepare(`INSERT OR REPLACE INTO crypto_assets (asset_key, symbol, name, last_price_usd, updated_at)
    VALUES ('test:asset', 'TEST', 'Test', 100, ?)`).run(new Date().toISOString());
  let n = 0;
  const trade = (side: "BUY" | "SELL" | "SHORT" | "COVER", price: number, notional = 20) => {
    db.prepare("UPDATE crypto_assets SET last_price_usd = ? WHERE asset_key = 'test:asset'").run(price);
    return executePaperOrder(db, { clientRequestId: `METRIC_ORDER_${++n}`, assetKey: "test:asset", symbol: "TEST",
      side, currentPriceUsd: price, notionalUsd: notional, orderType: "MARKET", riskProfile: "CONVEXITY",
      stopLossUsd: side === "SHORT" ? price * 1.05 : price * 0.95 });
  };
  return { db, trade };
}

describe("Executed accounting metrics and sector guard regressions", () => {
  it("ignores profitable unexecuted ML intentions and preserves every stored byte", () => {
    const { db } = fixture();
    db.prepare(`INSERT INTO paper_ml_experiences
      (asset_key,symbol,decision_action,brain_used,entry_price_usd,features_json,predicted_prob,created_at,evaluated_at,realized_return_pct)
      VALUES ('test:asset','TEST','BUY','QUANT',100,'{}',0.9,?,?,50)`)
      .run(new Date().toISOString(), new Date().toISOString());
    const before = db.serialize();
    const metrics = computeLiveQuantMetrics(db, getPaperPortfolioProjection(db));
    expect(metrics.closedTrades).toBe(0);
    expect(metrics.winRateRealizedPct).toBeNull();
    expect(metrics.profitFactor).toBeNull();
    expect(db.serialize()).toEqual(before);
    db.close();
  });

  it("counts full LONG/SHORT lifecycles, allocates partial exit entry fees and reconciles the ledger", () => {
    const { db, trade } = fixture();
    trade("BUY", 100);
    trade("SELL", 110, 10);
    let metrics = computeRealizedTradeMetrics(db, getSimulationStart(db));
    expect(metrics.closedTrades).toBe(0);
    expect(metrics.realizedNetPnlUsd).toBeGreaterThan(0);
    trade("SELL", 105, 100);
    trade("SHORT", 100);
    trade("COVER", 110, 100);
    metrics = computeRealizedTradeMetrics(db, getSimulationStart(db));
    const ledger = db.prepare(`SELECT SUM(CASE WHEN account_code='PAPER_REALIZED_PNL' THEN credit_micro-debit_micro
      WHEN account_code='PAPER_TRADING_FEES' THEN credit_micro-debit_micro ELSE 0 END) / 1000000.0 AS net FROM paper_postings`).get() as { net: number };
    expect(metrics.closedTrades).toBe(2);
    expect(metrics.closedWins).toBe(1);
    expect(metrics.closedLosses).toBe(1);
    expect(metrics.winRateRealizedPct).toBe(50);
    expect(metrics.closedNetPnlUsd).toBeCloseTo(ledger.net, 6);
    expect(metrics.realizedNetPnlUsd).toBeCloseTo(ledger.net, 6);
    expect(metrics.profitFactor).toBeGreaterThan(0);
    expect(metrics.profitFactor).toBeLessThan(1);
    expect(metrics.accountingComplete).toBe(true);
    db.close();
  });

  it("reports profitable short closures accurately and does not fabricate a capped profit factor", () => {
    const { db, trade } = fixture();
    trade("SHORT", 100);
    trade("COVER", 90, 100);
    const metrics = computeRealizedTradeMetrics(db, getSimulationStart(db));
    expect(metrics.closedWins).toBe(1);
    expect(metrics.winRateRealizedPct).toBe(100);
    expect(metrics.profitFactor).toBeNull();
    expect(metrics.profitFactorNoLosses).toBe(true);
    db.close();
  });

  it("does not pool unrelated unknown assets while preserving verified sector and duplicate-asset limits", () => {
    const base = { assetKey: "test", symbol: "MOVR", direction: "SHORT" as const, qty: 1, qtyAtomic: "100000000",
      avgEntryPriceUsd: 1, lastPriceUsd: 1, marketValueUsd: 20, unrealizedPnlUsd: 0, unrealizedPnlPct: 0,
      weightPct: 20, stopLossUsd: 1.1, takeProfitUsd: null };
    expect(checkSectorDiversification([base, { ...base, symbol: "HEI" }], "MIRA").allowed).toBe(true);
    expect(checkSectorDiversification([base, base], "MOVR").allowed).toBe(false);
    expect(checkSectorDiversification([{ ...base, symbol: "PEPE" }, { ...base, symbol: "DOGE" }], "WIF").allowed).toBe(false);
  });

  it("includes drawdown after observation 600 and excludes long gaps from 15-minute ratios", () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-01-01T00:00:00Z");
    vi.setSystemTime(start);
    const { db } = fixture();
    const ins = db.prepare(`INSERT INTO paper_equity_history
      (recorded_at,total_equity_usd,cash_usd,positions_value_usd,profit_usd,profit_pct,open_positions_count)
      VALUES (?,?,?,0,?,?,0)`);
    for (let i = 0; i < 605; i++) {
      const eq = i === 603 ? 120 : i === 604 ? 60 : 100;
      ins.run(new Date(start + i * 15 * 60_000).toISOString(), eq, eq, eq - 100, eq - 100);
    }
    ins.run(new Date(start + 610 * 15 * 60_000).toISOString(), 70, 70, -30, -30);
    const metrics = computeEquityMetrics(db, getSimulationStart(db), 100, 70);
    expect(metrics.observations).toBe(606);
    expect(metrics.maxDrawdownPct).toBe(-50);
    expect(metrics.missingReturnPeriods).toBe(5);
    expect(metrics.returnPeriods).toBe(604);
    expect(metrics.maxObservationGapMinutes).toBe(90);
    db.close();
  });

  it("requires 30 complete days and reports peak-to-trough drawdown, not profit from initial capital", () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-01-01T00:00:00Z");
    vi.setSystemTime(start);
    const { db } = fixture();
    const proj = getPaperPortfolioProjection(db);
    recordLiveEquitySnapshot(db, { ...proj, totalEquityUsd: 200 }, "TEST");
    vi.setSystemTime(start + 29.99 * 86_400_000);
    recordLiveEquitySnapshot(db, { ...proj, totalEquityUsd: 120 }, "TEST");
    const tracker = compute30DayOperationalTracker(db, { ...proj, totalEquityUsd: 120 });
    expect(tracker.daysElapsed).toBe(29);
    expect(tracker.maxDrawdownPct).toBe(-40);
    expect(tracker.readinessChecks[0].passed).toBe(false);
    expect(tracker.verdict).toBe("AJUSTEMENT_REQUIS");
    db.close();
  });

  it("explains sector refusals accurately instead of claiming cash is insufficient", () => {
    const { db } = fixture();
    const summary = buildPostExecutionNovaSummary({ universeScannedCount: 130, deepScannedCount: 24,
      aiOut: { decisions: [{ action: "BUY", symbol: "MIRA", allocation_pct: 20 }] } as any,
      actionsExecuted: ["[Diversification Secteur] Max 2 positions dans le secteur OTHER déjà atteint."],
      ordersExecuted: 0, portfolio: getPaperPortfolioProjection(db) });
    expect(summary).toContain("limite de concentration");
    expect(summary).not.toContain("cash insuffisant");
    db.close();
  });
});
