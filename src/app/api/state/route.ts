import { withPeaRoute } from "@/lib/db/pea-state";
import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import { getDb } from "@/lib/db/client";
import { getPortfolioProjection } from "@/lib/db/ledger";
import { getLatestPrice, getPriceSeries } from "@/lib/data/market";
import { evaluateRegimeSeries, GLIDEPATH_TIERS, GlidepathTier } from "@/lib/strategy/v6-engine";
import { computeLogicalSchedule } from "@/lib/strategy/schedule";
import { analyzeIntraMonth } from "@/lib/strategy/intramonth";
import {
  computeCompositeTensionIndex,
  computeCrashScenarios,
  computeDailyDecisionBanner,
  computePeaMomentumRanking,
  computeSmartMoneyCanaries,
} from "@/lib/strategy/radar";
import {
  evaluatePrequentialWalkForward,
  getLiveProspectiveSummary,
  runShadowMlArenaWalkForward,
} from "@/lib/strategy/calibration";

export const dynamic = "force-dynamic";

interface CachedHeavyAnalytics {
  key: string;
  computedAt: number;
  intraMonth: {
    wpea: ReturnType<typeof analyzeIntraMonth>;
    cl2: ReturnType<typeof analyzeIntraMonth>;
  };
  walkForward5d: ReturnType<typeof evaluatePrequentialWalkForward>;
  walkForward20d: ReturnType<typeof evaluatePrequentialWalkForward>;
  arenaWorld: ReturnType<typeof runShadowMlArenaWalkForward>;
  arenaCl2: ReturnType<typeof runShadowMlArenaWalkForward>;
}

let cachedAnalytics: CachedHeavyAnalytics | null = null;

async function GETHandler() {
  try {
    const db = getDb();
    const configRows = db.prepare("SELECT key, value FROM protocol_config").all() as Array<{
      key: string;
      value: string;
    }>;
    const config: Record<string, string> = {};
    for (const r of configRows) config[r.key] = r.value;

    const projection = getPortfolioProjection(db);

    const tickers = [
      "WPEA.PA", "DCAM.PA", "CW8.PA", "ESE.PA", "PSP5.PA", "PUST.PA", "ESEH.PA",
      "CL2.PA", "LQQ.PA", "LVC.PA", "ETZ.PA", "PAEEM.PA", "TPXE.PA", "PINR.PA", "CAC.PA",
      "^GSPC", "^NDX", "^FCHI", "^STOXX50E", "^GDAXI", "^N225",
      "^VIX", "^VIX3M", "^SKEW", "HYG", "IEF", "TLT", "RSP", "SPY", "IWM", "XLY", "XLP", "SOXX",
      "^TNX", "^IRX", "DX-Y.NYB", "EURUSD=X", "JPY=X", "GC=F", "HG=F", "CL=F", "BTC-USD",
    ];
    const latestPrices: Record<string, { date: string; close: number } | null> = {};
    for (const t of tickers) {
      latestPrices[t] = getLatestPrice(db, t);
    }

    // Fallback default prices (25/11/2026 verified) if DB not synced yet
    const wpeaPrice = latestPrices["WPEA.PA"]?.close ?? 6.71;
    const cl2Price = latestPrices["CL2.PA"]?.close ?? 28.6;

    const signalSeries = getPriceSeries(db, "ESE.PA", 500);
    const regimeEval = evaluateRegimeSeries(signalSeries.map((s) => s.close));

    const wpeaSeries = getPriceSeries(db, "WPEA.PA", 500);
    const cl2Series = getPriceSeries(db, "CL2.PA", 500);
    const cw8LongSeries = getPriceSeries(db, "CW8.PA", 4000);
    const cl2LongSeries = getPriceSeries(db, "CL2.PA", 4000);
    const todayIso = new Date().toISOString().slice(0, 10);

    const cacheKey = [
      todayIso,
      wpeaSeries.length,
      wpeaSeries[wpeaSeries.length - 1]?.date ?? "",
      cw8LongSeries.length,
      cw8LongSeries[cw8LongSeries.length - 1]?.date ?? "",
      cl2LongSeries.length,
      cl2LongSeries[cl2LongSeries.length - 1]?.date ?? "",
    ].join("|");

    if (!cachedAnalytics || cachedAnalytics.key !== cacheKey || Date.now() - cachedAnalytics.computedAt > 60_000) {
      const worldBase = cw8LongSeries.length >= 200 ? cw8LongSeries : wpeaSeries;
      const worldArenaBase = cw8LongSeries.length >= 320 ? cw8LongSeries : wpeaSeries;
      cachedAnalytics = {
        key: cacheKey,
        computedAt: Date.now(),
        intraMonth: {
          wpea: analyzeIntraMonth("WPEA.PA", wpeaSeries.length >= 60 ? wpeaSeries : cw8LongSeries, todayIso),
          cl2: analyzeIntraMonth("CL2.PA", cl2LongSeries.length >= 60 ? cl2LongSeries : cl2Series, todayIso),
        },
        walkForward5d: evaluatePrequentialWalkForward(worldBase, 5),
        walkForward20d: evaluatePrequentialWalkForward(worldBase, 20),
        arenaWorld: runShadowMlArenaWalkForward("CW8/WPEA", worldArenaBase),
        arenaCl2: runShadowMlArenaWalkForward("CL2.PA", cl2LongSeries),
      };
    }
    const intraMonth = cachedAnalytics.intraMonth;

    const proposedOrders = db
      .prepare(
        `SELECT p.*, d.cycle_key, d.verdict_label, d.decision_date
         FROM proposed_orders p
         JOIN decision_cycles d ON d.id = p.decision_cycle_id
         ORDER BY p.id DESC
         LIMIT 40`
      )
      .all();

    const recentExecutions = db
      .prepare(
        `SELECT e.*, p.action, p.ticker, p.isin, p.pocket, p.proposed_qty
         FROM executions e
         JOIN proposed_orders p ON p.id = e.proposed_order_id
         ORDER BY e.id DESC
         LIMIT 50`
      )
      .all();

    const ledgerEntries = db
      .prepare(
        `SELECT le.*,
                (SELECT SUM(debit_micro) FROM ledger_postings lp WHERE lp.entry_id = le.id) AS total_micro
         FROM ledger_entries le
         ORDER BY le.id DESC
         LIMIT 50`
      )
      .all();

    const datedLots = db.prepare("SELECT * FROM dated_lots ORDER BY id DESC LIMIT 20").all();
    const circuitBreakers = db
      .prepare("SELECT * FROM circuit_breaker_events ORDER BY id DESC LIMIT 20")
      .all();
    const emotionalCheckins = db
      .prepare("SELECT * FROM emotional_checkins ORDER BY id DESC LIMIT 12")
      .all();
    const news = db
      .prepare("SELECT * FROM news_items ORDER BY published_at DESC, id DESC LIMIT 120")
      .all();
    const macroSeriesRaw = db
      .prepare(
        `SELECT series_id, obs_date, vintage_date, value, source
         FROM macro_series
         ORDER BY series_id ASC, obs_date DESC, vintage_date DESC`
      )
      .all() as Array<{ series_id: string; obs_date: string; vintage_date: string; value: number; source: string }>;
    const macroSeen = new Set<string>();
    const macroSeries = macroSeriesRaw.filter((m) => {
      if (macroSeen.has(m.series_id)) return false;
      macroSeen.add(m.series_id);
      return true;
    });
    const macroEvents = db
      .prepare("SELECT * FROM macro_events ORDER BY event_timestamp_utc ASC LIMIT 12")
      .all();
    const latestCommittee = db
      .prepare("SELECT * FROM ai_committee_runs ORDER BY id DESC LIMIT 1")
      .get() as { output_json?: string; [k: string]: unknown } | undefined;
    const latestBacktest = db
      .prepare("SELECT * FROM backtest_runs ORDER BY id DESC LIMIT 1")
      .get() as { summary_json?: string; curves_json?: string; [k: string]: unknown } | undefined;

    // Load agent & skill markdown files for the Studio tab
    const root = process.cwd();
    const mdPaths = [
      "agents/01-news-macro-analyst.md",
      "agents/02-risk-data-auditor.md",
      "agents/03-behavioral-coach-redteam.md",
      "agents/04-shadow-overlay.md",
      "skills/pea-boursobank-rules.md",
      "skills/v6-lifecycle-protocol.md",
      "skills/news-hypothesis-protocol.md",
      "skills/behavioral-discipline.md",
    ];
    const markdownFiles = mdPaths.map((rel) => {
      const full = path.join(root, rel);
      return {
        path: rel,
        content: fs.existsSync(full) ? fs.readFileSync(full, "utf8") : "",
      };
    });

    const tier = (config.glidepath_tier as GlidepathTier) || "A";
    const radarTickers = [
      "WPEA.PA", "CL2.PA", "LQQ.PA", "ESE.PA", "PUST.PA", "ETZ.PA", "PAEEM.PA", "TPXE.PA", "PINR.PA",
      "^VIX", "^VIX3M", "HYG", "IEF", "RSP", "SPY", "XLY", "XLP", "HG=F", "GC=F",
    ];
    const seriesByTicker: Record<string, ReturnType<typeof getPriceSeries>> = {};
    for (const rt of radarTickers) {
      seriesByTicker[rt] = getPriceSeries(db, rt, 280);
    }

    const canaries = computeSmartMoneyCanaries(seriesByTicker);
    const momentumRanking = computePeaMomentumRanking(seriesByTicker);
    const vixCanary = canaries.find((c) => c.id === "vix_term");
    const vixNow = latestPrices["^VIX"]?.close;
    const vix3mNow = latestPrices["^VIX3M"]?.close;
    // Use the exact same common-date aligned VIX/VIX3M ratio across Cockpit & Charts (zero mismatch!)
    const vixRatioNow = vixCanary?.value ?? (vixNow && vix3mNow ? Number((vixNow / vix3mNow).toFixed(4)) : null);
    const schedule = computeLogicalSchedule({
      todayIso: new Date().toISOString().slice(0, 10),
      regime: regimeEval.regime,
      rv20Triggered: regimeEval.rv20Triggered,
      vixRatio: vixRatioNow,
      phase0GatePassed: config.phase0_gate_passed === "1",
      upcomingEvents: macroEvents as Array<{ event_type: string; event_timestamp_utc: string; title: string }>,
    });

    const creditCanary = canaries.find((c) => c.id === "credit");
    const tensionIndex = computeCompositeTensionIndex({
      smaRatio: regimeEval.ratio,
      rv20: regimeEval.rv20Annualized,
      vixRatio: vixRatioNow,
      hygIef20dPct: creditCanary?.change20dPct ?? null,
    });

    const totalBookEur =
      (projection.positions.reduce((acc, p) => acc + p.bookValueMicro, 0) +
        projection.cashCoreSettledMicro +
        projection.cashTacticalSettledMicro) /
      1e6;
    const crashScenarios = computeCrashScenarios(Math.max(100, totalBookEur));
    const cnnFngRow = (macroSeries as Array<{ series_id: string; value: number }>).find(
      (m) => m.series_id === "CNN_FEAR_GREED"
    );
    const dailyBanner = computeDailyDecisionBanner({
      isTodayFullCommonSession: schedule.isTodayFullCommonSession,
      todayStatus: schedule.todayStatus,
      nextBuyDateLabel: schedule.nextBuyWindow.dateLabel,
      nextBuyIso: schedule.nextBuyWindow.isoDate,
      regime: regimeEval.regime,
      smaRatio: regimeEval.ratio,
      phase0GatePassed: config.phase0_gate_passed === "1",
      rv20Triggered: regimeEval.rv20Triggered,
      rv20Annualized: regimeEval.rv20Annualized,
      vixRatio: vixRatioNow,
      cnnFearGreed: cnnFngRow?.value ?? null,
      hasData: signalSeries.length >= 200,
      tensionScore: tensionIndex.score0To100,
    });

    return NextResponse.json({
      config: {
        ...config,
        fred_api_key_configured: Boolean(config.fred_api_key?.trim()),
        fred_api_key: undefined,
      },
      tierConfig: GLIDEPATH_TIERS[tier],
      schedule,
      intraMonth,
      radar: {
        canaries,
        momentumRanking,
        tensionIndex,
        crashScenarios,
        dailyBanner,
      },
      calibration: {
        walkForward5d: cachedAnalytics.walkForward5d,
        walkForward20d: cachedAnalytics.walkForward20d,
        arenaWorld: cachedAnalytics.arenaWorld,
        arenaCl2: cachedAnalytics.arenaCl2,
        liveProspective: getLiveProspectiveSummary(db),
      },
      projection,
      market: {
        latestPrices,
        wpeaPrice,
        cl2Price,
        regime: regimeEval,
        signalSeries: signalSeries.slice(-260),
        wpeaSeries: wpeaSeries.slice(-260),
        cl2Series: cl2Series.slice(-260),
      },
      proposedOrders,
      recentExecutions,
      ledgerEntries,
      datedLots,
      circuitBreakers,
      emotionalCheckins,
      news,
      macroSeries,
      macroEvents,
      latestCommittee: latestCommittee
        ? {
            ...latestCommittee,
            parsedOutput: latestCommittee.output_json ? JSON.parse(latestCommittee.output_json) : null,
          }
        : null,
      latestBacktest: latestBacktest
        ? {
            ...latestBacktest,
            report: latestBacktest.summary_json ? JSON.parse(latestBacktest.summary_json) : null,
          }
        : null,
      markdownFiles,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur serveur état global" },
      { status: 500 }
    );
  }
}

export const GET = withPeaRoute(GETHandler, false);
