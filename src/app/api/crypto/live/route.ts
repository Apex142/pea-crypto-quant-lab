import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { getPaperPortfolioProjection } from "@/lib/crypto/execution/paper-engine";
import {
  compute30DayOperationalTracker,
  recordLiveEquitySnapshot,
  refreshLiveBinanceQuotes,
  runLiveAutoPilotCycle,
} from "@/lib/crypto/execution/live-autopilot";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";

async function GETHandler(req: Request) {
  try {
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const url = new URL(req.url);
    const refreshPrices = url.searchParams.get("refresh") !== "0";

    let quotesCount = 0;
    if (refreshPrices) {
      try {
        const quotes = await refreshLiveBinanceQuotes(db);
        quotesCount = quotes.length;
      } catch {
        // Offline / rate-limit fallback: still serve local state cleanly
      }
    }

    const portfolio = getPaperPortfolioProjection(db);
    const lastHist = db
      .prepare("SELECT recorded_at FROM paper_equity_history ORDER BY id DESC LIMIT 1")
      .get() as { recorded_at: string } | undefined;
    const elapsedSec = lastHist ? (Date.now() - new Date(lastHist.recorded_at).getTime()) / 1000 : 9999;
    if (elapsedSec >= 60) {
      recordLiveEquitySnapshot(db, portfolio, "LIVE_MARK");
    }

    const resetRow = db
      .prepare(
        `SELECT MAX(created_at) AS since_at FROM paper_ledger_entries
         WHERE entry_type IN ('INITIAL_VIRTUAL_SEED', 'PAPER_RESET')`
      )
      .get() as { since_at: string | null };
    const sinceAt = resetRow?.since_at ?? "1970-01-01T00:00:00.000Z";

    const equityHistory = db
      .prepare(
        `SELECT recorded_at AS recordedAt, total_equity_usd AS totalEquityUsd,
                profit_usd AS profitUsd, profit_pct AS profitPct, market_regime AS regime
         FROM paper_equity_history
         WHERE recorded_at >= ?
         ORDER BY id DESC LIMIT 120`
      )
      .all(sinceAt)
      .reverse();

    const autopilotLogs = db
      .prepare("SELECT * FROM paper_autopilot_logs ORDER BY id DESC LIMIT 20")
      .all();

    return NextResponse.json({
      liveUpdatedAt: new Date().toISOString(),
      quotesCount,
      portfolio,
      equityHistory,
      autopilotLogs,
      tracker30d: compute30DayOperationalTracker(db, portfolio),
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur live crypto" }, { status: 500 });
  }
}

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    let executeTrades = true;
    try {
      const body = await req.json();
      if (typeof body?.executeTrades === "boolean") executeTrades = body.executeTrades;
    } catch {
      // default true
    }

    const result = await runLiveAutoPilotCycle(db, { executeTrades, maxOpenPositions: 3 });
    if (executeTrades) {
      await persistCryptoDbToCloud(db);
    }

    const resetRow = db
      .prepare(
        `SELECT MAX(created_at) AS since_at FROM paper_ledger_entries
         WHERE entry_type IN ('INITIAL_VIRTUAL_SEED', 'PAPER_RESET')`
      )
      .get() as { since_at: string | null };
    const sinceAt = resetRow?.since_at ?? "1970-01-01T00:00:00.000Z";

    const equityHistory = db
      .prepare(
        `SELECT recorded_at AS recordedAt, total_equity_usd AS totalEquityUsd,
                profit_usd AS profitUsd, profit_pct AS profitPct, market_regime AS regime
         FROM paper_equity_history
         WHERE recorded_at >= ?
         ORDER BY id DESC LIMIT 120`
      )
      .all(sinceAt)
      .reverse();
    const autopilotLogs = db
      .prepare("SELECT * FROM paper_autopilot_logs ORDER BY id DESC LIMIT 20")
      .all();

    return NextResponse.json({ ...result, equityHistory, autopilotLogs });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur Pilote Auto" }, { status: 500 });
  }
}

export const GET = withCryptoRoute(GETHandler, true);

export const POST = withCryptoRoute(POSTHandler, true);
