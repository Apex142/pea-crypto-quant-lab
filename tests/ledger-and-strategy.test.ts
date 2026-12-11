import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { openDatabase, backupDatabase } from "@/lib/db/client";
import {
  getPortfolioProjection,
  postJournalEntry,
  recordDeposit,
  skipProposedOrder,
  validateCheckboxExecution,
} from "@/lib/db/ledger";
import { computeBoursoBankFeeMicro, eurToMicro } from "@/lib/money";
import {
  computeMonthlyPlan,
  evaluateRegimeSeries,
  resolveIrreversibleTier,
} from "@/lib/strategy/v6-engine";
import { DailyBar, runPhase0Backtest } from "@/lib/strategy/backtest";
import { computeLogicalSchedule } from "@/lib/strategy/schedule";
import { analyzeIntraMonth, computeIntraMonthDeadline } from "@/lib/strategy/intramonth";
import { computeCompositeTensionIndex, computeCrashScenarios, computeDailyDecisionBanner } from "@/lib/strategy/radar";
import { computeWis, evaluatePrequentialWalkForward, runShadowMlArenaWalkForward } from "@/lib/strategy/calibration";

describe("V6.2 Double-Entry SQLite Ledger & Checkbox Workflow", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openDatabase(":memory:");
  });

  it("seeds exact 646 EUR initial PEA positions with balanced double-entry invariant", () => {
    const proj = getPortfolioProjection(db);
    expect(proj.invariantBalanced).toBe(true);
    expect(proj.totalDepositsMicro).toBe(eurToMicro(646));
    expect(proj.positions.length).toBe(3);
    const wpea = proj.positions.find((p) => p.accountCode === "ASSET_WPEA_CORE");
    expect(wpea?.qty).toBe(43);
    expect(wpea?.bookValueMicro).toBe(eurToMicro(289));
  });

  it("rejects unbalanced journal entries and preserves rollback atomicity", () => {
    expect(() =>
      postJournalEntry(db, {
        clientRequestId: "BAD_UNBALANCED",
        entryType: "ADJUSTMENT",
        tradeDate: "2026-11-26",
        settlementDate: "2026-11-26",
        description: "Test unbalanced",
        postings: [
          { accountCode: "CASH_CORE_SETTLED", debitMicro: eurToMicro(100), creditMicro: 0 },
          { accountCode: "EQUITY_DEPOSITS", debitMicro: 0, creditMicro: eurToMicro(99) },
        ],
      })
    ).toThrow(/Double-entry invariant violated/);

    const proj = getPortfolioProjection(db);
    expect(proj.invariantBalanced).toBe(true);
    expect(proj.cashCoreSettledMicro).toBe(0);
  });

  it("supports partial fills (non-terminal PARTIALLY_EXECUTED), rejects overfills, and enforces idempotency", () => {
    recordDeposit(db, {
      clientRequestId: "DEP_2026_11",
      amountMicro: eurToMicro(500),
      tradeDate: "2026-11-26",
      pocket: "CORE",
      description: "Versement novembre",
    });

    const now = new Date().toISOString();
    const cycleRes = db
      .prepare(
        `INSERT INTO decision_cycles
         (cycle_key, cycle_type, decision_date, deposit_micro, regime_state, glidepath_tier, phase0_gate_passed, manifest_hash, verdict_label, summary, created_at)
         VALUES ('2026-11-MONTHLY', 'MONTHLY', '2026-11-26', ?, 'GREEN', 'A', 0, 'hash123', 'GO', 'Test', ?)`
      )
      .run(eurToMicro(500), now);

    const ordRes = db
      .prepare(
        `INSERT INTO proposed_orders
         (decision_cycle_id, leg_index, action, isin, ticker, pocket, proposed_qty, filled_qty, limit_price_micro, estimated_fee_micro, status, is_mandatory_risk_exit, execution_window, rationale, created_at, updated_at)
         VALUES (?, 0, 'BUY', 'IE0002XZSHO1', 'WPEA', 'CORE', 40, 0, ?, 0, 'PROPOSED', 0, '15:45-17:15 Europe/Paris', 'Core', ?, ?)`
      )
      .run(Number(cycleRes.lastInsertRowid), eurToMicro(6.71), now, now);

    const orderId = Number(ordRes.lastInsertRowid);

    // Partial fill 1: 25 shares
    const exec1 = validateCheckboxExecution(db, {
      proposedOrderId: orderId,
      clientRequestId: "REQ_FILL_1",
      actualQty: 25,
      actualUnitPriceMicro: eurToMicro(6.71),
      actualFeeMicro: 0,
      tradeDate: "2026-11-26",
      settlementDate: "2026-11-26",
      emotionalTag: "CALME",
    });
    expect(exec1.newStatus).toBe("PARTIALLY_EXECUTED");

    // Idempotent replay of REQ_FILL_1 must NOT double-fill
    const replay = validateCheckboxExecution(db, {
      proposedOrderId: orderId,
      clientRequestId: "REQ_FILL_1",
      actualQty: 25,
      actualUnitPriceMicro: eurToMicro(6.71),
      actualFeeMicro: 0,
      tradeDate: "2026-11-26",
      settlementDate: "2026-11-26",
      emotionalTag: "CALME",
    });
    expect(replay.executionId).toBe(exec1.executionId);

    // Overfill (16 > remaining 15) must fail
    expect(() =>
      validateCheckboxExecution(db, {
        proposedOrderId: orderId,
        clientRequestId: "REQ_OVERFILL",
        actualQty: 16,
        actualUnitPriceMicro: eurToMicro(6.71),
        actualFeeMicro: 0,
        tradeDate: "2026-11-26",
        settlementDate: "2026-11-26",
        emotionalTag: "CALME",
      })
    ).toThrow(/Sur-exécution interdite/);

    // Partial fill 2: remaining 15 shares -> EXECUTED
    const exec2 = validateCheckboxExecution(db, {
      proposedOrderId: orderId,
      clientRequestId: "REQ_FILL_2",
      actualQty: 15,
      actualUnitPriceMicro: eurToMicro(6.72),
      actualFeeMicro: 0,
      tradeDate: "2026-11-26",
      settlementDate: "2026-11-26",
      emotionalTag: "CALME",
    });
    expect(exec2.newStatus).toBe("EXECUTED");

    const proj = getPortfolioProjection(db);
    expect(proj.invariantBalanced).toBe(true);
    const wpea = proj.positions.find((p) => p.accountCode === "ASSET_WPEA_CORE");
    expect(wpea?.qty).toBe(43 + 40);
  });

  it("triggers CRITICAL circuit breaker when a mandatory risk exit is skipped", () => {
    const now = new Date().toISOString();
    const cycleRes = db
      .prepare(
        `INSERT INTO decision_cycles
         (cycle_key, cycle_type, decision_date, deposit_micro, regime_state, glidepath_tier, phase0_gate_passed, manifest_hash, verdict_label, summary, created_at)
         VALUES ('2026-11-EXIT', 'REGIME_SWITCH', '2026-11-26', 0, 'RED', 'A', 1, 'hash123', 'EXIT', 'SMA200 OFF', ?)`
      )
      .run(now);
    const ordRes = db
      .prepare(
        `INSERT INTO proposed_orders
         (decision_cycle_id, leg_index, action, isin, ticker, pocket, proposed_qty, filled_qty, limit_price_micro, estimated_fee_micro, status, is_mandatory_risk_exit, execution_window, rationale, created_at, updated_at)
         VALUES (?, 0, 'SELL', 'FR0010755611', 'CL2', 'TACTICAL', 10, 0, ?, 0, 'PROPOSED', 1, '15:45-17:15 Europe/Paris', 'Sortie SMA200', ?, ?)`
      )
      .run(Number(cycleRes.lastInsertRowid), eurToMicro(28.6), now, now);

    const res = skipProposedOrder(db, Number(ordRes.lastInsertRowid), "Je pense que ça va rebondir");
    expect(res.circuitBreakerTriggered).toBe(true);

    const cb = db.prepare("SELECT * FROM circuit_breaker_events WHERE severity = 'CRITICAL'").all();
    expect(cb.length).toBe(1);
  });

  it("performs safe VACUUM INTO backup on WAL database", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pea-db-test-"));
    try {
      const dbPath = path.join(tmpDir, "invest.db");
      const backupPath = path.join(tmpDir, "backup.db");
      const diskDb = openDatabase(dbPath);
      backupDatabase(diskDb, backupPath);
      diskDb.close();

      expect(fs.existsSync(backupPath)).toBe(true);
      const verifyDb = new Database(backupPath, { readonly: true });
      const count = (verifyDb.prepare("SELECT COUNT(*) AS c FROM accounts").get() as { c: number }).c;
      verifyDb.close();
      expect(count).toBeGreaterThanOrEqual(10);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("V6.2 Strategy Engine, Lexicographic C_m & Phase 0 Backtest", () => {
  it("computes BoursoBank PEA legal 0.50% fee cap accurately", () => {
    expect(computeBoursoBankFeeMicro(eurToMicro(200))).toBe(eurToMicro(1.0)); // 0.50% cap < 1.99
    expect(computeBoursoBankFeeMicro(eurToMicro(1000))).toBe(eurToMicro(5.0)); // 0.50% cap < 0.60%
    expect(computeBoursoBankFeeMicro(eurToMicro(300), { isBoursoMarketsFreeBuy: true })).toBe(0);
  });

  it("enforces irreversible Glidepath ratchet (never steps backward)", () => {
    expect(
      resolveIrreversibleTier({
        currentTier: "A",
        cumulativeDepositsEur: 10_500,
        consecutiveMonthEndsAbove10k: 0,
        consecutiveMonthEndsAbove30k: 0,
      })
    ).toBe("B");

    // Once at B, dropping back below 10k NEVER reverts to A
    expect(
      resolveIrreversibleTier({
        currentTier: "B",
        cumulativeDepositsEur: 8_000,
        consecutiveMonthEndsAbove10k: 0,
        consecutiveMonthEndsAbove30k: 0,
      })
    ).toBe("B");
  });

  it("handles variable C_m edge fixtures (0, 199.99, 200, 250, 400 EUR) without deadlocking 250 EUR", () => {
    const base = {
      tier: "A" as const,
      regime: "GREEN" as const,
      phase0GatePassed: true,
      cashCoreFreeMicro: 0,
      cashTacticalFreeMicro: 0,
      wpeaValueMicro: eurToMicro(289),
      cl2ValueMicro: 0,
      legacyValueMicro: eurToMicro(357),
      wpeaLimitPriceMicro: eurToMicro(6.71),
      cl2LimitPriceMicro: eurToMicro(28.6),
      minOrderMicro: eurToMicro(200),
    };

    // 199.99 EUR -> WAIT (below 200 EUR BoursoBank floor)
    const r199 = computeMonthlyPlan({ ...base, depositMicro: eurToMicro(199.99) });
    expect(r199.orders.length).toBe(0);

    // 250 EUR -> single anti-blocking order into underweight CL2 (NOT split 100/150!)
    const r250 = computeMonthlyPlan({ ...base, depositMicro: eurToMicro(250) });
    expect(r250.orders.length).toBe(1);
    expect(r250.orders[0].ticker).toBe("CL2");
    expect(r250.orders[0].notionalMicro).toBeGreaterThanOrEqual(eurToMicro(200));

    // Before Phase 0 Gate -> NEVER proposes CL2
    const rLocked = computeMonthlyPlan({ ...base, phase0GatePassed: false, depositMicro: eurToMicro(400) });
    expect(rLocked.orders.every((o) => o.ticker === "WPEA")).toBe(true);
  });

  it("evaluates SMA200 regime transitions and runs full causal Phase 0 backtest", () => {
    const bull = Array.from({ length: 220 }, (_, i) => 100 + i * 0.2);
    expect(evaluateRegimeSeries(bull).regime).toBe("GREEN");

    const crash = [...bull, 90, 88, 85];
    expect(evaluateRegimeSeries(crash).regime).toBe("RED");

    const syntheticBars: DailyBar[] = [];
    let s = 100;
    let w = 4;
    let c = 10;
    let l = 200;
    const start = new Date("2015-01-02");
    for (let i = 0; i < 1200; i++) {
      const d = new Date(start.getTime() + i * 86400000);
      const r = i > 600 && i < 660 ? -0.005 : 0.0005;
      s *= 1 + r;
      w *= 1 + r * 0.9;
      c *= 1 + 2 * r - 0.0001;
      l *= 1 + 2.2 * r - 0.00015;
      syntheticBars.push({
        date: d.toISOString().slice(0, 10),
        wpeaClose: w,
        cl2Close: c,
        lqqClose: l,
        signalClose: s,
        estrAnnualRate: 0.025,
      });
    }

    const report = runPhase0Backtest(syntheticBars);
    expect(report.sensitivityGrid.totalVariants).toBe(27);
    expect(report.profileSummaries.length).toBe(3);
    expect(report.portfolios.wpea1x.finalCapitalEur).toBeGreaterThan(0);
  });

  it("computes logical next dates skipping US Thanksgiving holiday and half-day", () => {
    const sched = computeLogicalSchedule({
      todayIso: "2026-11-26",
      regime: "GREEN",
      rv20Triggered: true,
      vixRatio: 1.025,
      phase0GatePassed: false,
      upcomingEvents: [
        { event_type: "FOMC", event_timestamp_utc: "2026-12-09T19:00:00Z", title: "FOMC" },
      ],
    });
    expect(sched.isTodayFullCommonSession).toBe(false);
    expect(sched.nextSync.isoDate).toBe("2026-11-30"); // Skips Thu 26 (Thanksgiving) & Fri 27 (half-day) & weekend!
    expect(sched.nextBuyWindow.isoDate).toBe("2026-11-30");
    expect(sched.nextMilestone.isoDate).toBe("2026-12-07"); // +5 full common sessions minimum for RV20 cooldown
  });

  it("enforces strict intra-month deadline (never spills Jan 25 into Feb) and valid monotonic fan chart", () => {
    const dl = computeIntraMonthDeadline("2026-01-25");
    expect(dl.deadlineIso.startsWith("2026-01-")).toBe(true); // MUST stay in January!

    const bars = Array.from({ length: 120 }, (_, i) => {
      const d = new Date(Date.UTC(2026, 0, 2) + i * 86400000).toISOString().slice(0, 10);
      const c = 6.5 + Math.sin(i / 8) * 0.25 + i * 0.004;
      return { date: d, open: c, high: c * 1.01, low: c * 0.99, close: c, volume: 1000, currency: "EUR", source: "test" };
    });

    const res = analyzeIntraMonth("WPEA.PA", bars, "2026-05-04");
    expect(res).not.toBeNull();
    expect(res!.limitAnalysis.targetLimitPrice).toBeLessThan(res!.currentPrice);
    const futurePts = res!.fanChart.filter((p) => p.historical === null);
    expect(futurePts.length).toBe(20);
    for (const pt of futurePts) {
      expect(pt.p10!).toBeLessThanOrEqual(pt.p25!);
      expect(pt.p25!).toBeLessThanOrEqual(pt.p50!);
      expect(pt.p50!).toBeLessThanOrEqual(pt.p75!);
      expect(pt.p75!).toBeLessThanOrEqual(pt.p90!);
    }
  });

  it("computes bounded V6.4 Composite Tension Index (0-100), crash scenarios and deterministic banner", () => {
    const calm = computeCompositeTensionIndex({ smaRatio: 1.06, rv20: 0.12, vixRatio: 0.85, hygIef20dPct: 2.0 });
    expect(calm.score0To100).toBe(0);
    expect(calm.label).toBe("CALME");

    const stress = computeCompositeTensionIndex({ smaRatio: 0.91, rv20: 0.42, vixRatio: 1.15, hygIef20dPct: -5.0 });
    expect(stress.score0To100).toBe(100);
    expect(stress.label).toBe("STRESS ÉLEVÉ");

    const missing = computeCompositeTensionIndex({ smaRatio: null, rv20: null, vixRatio: null, hygIef20dPct: null });
    expect(missing.score0To100).toBeNull();
    expect(missing.label).toBe("INDISPONIBLE");

    const crash = computeCrashScenarios(1000);
    expect(crash[0].shock50.lossEur).toBe(-500);
    expect(crash[0].shock50.remainingEur).toBe(500);

    const banner = computeDailyDecisionBanner({
      isTodayFullCommonSession: false,
      todayStatus: "Demi-séance NYSE",
      nextBuyDateLabel: "lundi 30 novembre 2026",
      regime: "GREEN",
      phase0GatePassed: true,
      rv20Triggered: false,
      hasData: true,
      tensionScore: 30,
    });
    expect(banner.tone).toBe("AMBER");
    expect(banner.actionBadge).toContain("ATTENDS");
  });

  it("validates V6.5 prequential walk-forward calibration, WIS and causal purged Shadow ML Arena", () => {
    const bars = Array.from({ length: 700 }, (_, i) => {
      const d = new Date(Date.UTC(2022, 0, 3) + i * 86400000).toISOString().slice(0, 10);
      const shock = i > 350 && i < 380 ? -0.008 : 0.0005;
      const noise = Math.sin(i * 17.31) * 0.011;
      const prev = i === 0 ? 10 : 10 * Math.exp(i * 0.0003 + Math.sin(i / 20) * 0.08 + shock + noise);
      return { date: d, open: prev, high: prev * 1.01, low: prev * 0.99, close: prev, volume: 1000, currency: "EUR", source: "test" };
    });

    const cal5 = evaluatePrequentialWalkForward(bars, 5);
    expect(cal5.effectiveSamples).toBeGreaterThanOrEqual(100);
    expect(cal5.recommendedVolScale).toBeGreaterThanOrEqual(0.8);
    expect(cal5.recommendedVolScale).toBeLessThanOrEqual(1.4);
    expect(cal5.meanWis).toBeGreaterThan(0);

    const wisInside = computeWis(10, { p10: 9, p25: 9.5, p50: 10, p75: 10.5, p90: 11 });
    const wisOutside = computeWis(13, { p10: 9, p25: 9.5, p50: 10, p75: 10.5, p90: 11 });
    expect(wisOutside).toBeGreaterThan(wisInside);

    const arena = runShadowMlArenaWalkForward("TEST", bars);
    expect(arena).not.toBeNull();
    expect(arena!.effectiveSamples).toBeGreaterThan(20);
    expect(arena!.brierMlLogistic).toBeGreaterThanOrEqual(0);
    expect(arena!.brierMlLogistic).toBeLessThanOrEqual(1);
  });

  it("supports selectable monthly strategy profiles (SERENITE / EQUILIBRE / DYNAMIQUE) with new-money-only and Glidepath cap", () => {
    const base = {
      tier: "A" as const,
      regime: "GREEN" as const,
      phase0GatePassed: false,
      depositMicro: eurToMicro(600),
      cashCoreFreeMicro: 0,
      cashTacticalFreeMicro: 0,
      wpeaValueMicro: eurToMicro(289),
      cl2ValueMicro: 0,
      legacyValueMicro: eurToMicro(357),
      wpeaLimitPriceMicro: eurToMicro(7.05),
      cl2LimitPriceMicro: eurToMicro(31.75),
      minOrderMicro: eurToMicro(200),
      isWpeaBoursoMarketsFree: true,
    };

    const pSer = computeMonthlyPlan({ ...base, strategyProfile: "SERENITE" });
    expect(pSer.orders.every((o) => o.action === "BUY" && o.ticker === "WPEA")).toBe(true);

    const pEq = computeMonthlyPlan({ ...base, strategyProfile: "EQUILIBRE" });
    expect(pEq.orders.every((o) => o.action === "BUY")).toBe(true);
    expect(pEq.orders.some((o) => o.ticker === "CL2")).toBe(true);

    const pDyn = computeMonthlyPlan({ ...base, strategyProfile: "DYNAMIQUE" });
    expect(pDyn.orders.every((o) => o.action === "BUY")).toBe(true);
    const cl2Dyn = pDyn.orders.find((o) => o.ticker === "CL2")?.notionalMicro ?? 0;
    const cl2Eq = pEq.orders.find((o) => o.ticker === "CL2")?.notionalMicro ?? 0;
    expect(cl2Dyn).toBeGreaterThanOrEqual(cl2Eq);
  });
});
