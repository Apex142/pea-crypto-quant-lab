import { withCommittedCryptoRoute, withCryptoRoute, withCryptoState } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import type Database from "better-sqlite3";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { getPaperPortfolioProjection } from "@/lib/crypto/execution/paper-engine";
import {
  compute30DayOperationalTracker,
  recordLiveEquitySnapshot,
  refreshLiveBinanceQuotes,
  runLiveAutoPilotCycle,
} from "@/lib/crypto/execution/live-autopilot";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";

function liveResponse(db: Database.Database, updatedAt: string | null, quotesCount = 0) {
  const portfolio = getPaperPortfolioProjection(db);
  const lastHist = db.prepare("SELECT recorded_at FROM paper_equity_history ORDER BY id DESC LIMIT 1")
    .get() as { recorded_at: string } | undefined;
  try {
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
      liveUpdatedAt: updatedAt ?? lastHist?.recorded_at ?? null,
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

async function refreshHandler() {
  try {
    const db = getCryptoDb();
    const quotesCount = await withCryptoState(async () => refreshLiveBinanceQuotes(db).then(quotes => quotes.length).catch(() => 0), true);
    const lastHist = db.prepare("SELECT recorded_at FROM paper_equity_history ORDER BY id DESC LIMIT 1")
      .get() as { recorded_at: string } | undefined;
    const elapsedSec = lastHist ? (Date.now() - new Date(lastHist.recorded_at).getTime()) / 1000 : 9999;
    if (elapsedSec >= 60) {
      await withCryptoState(async () => recordLiveEquitySnapshot(db, getPaperPortfolioProjection(db), "LIVE_MARK"), true);
    }
    return liveResponse(db, new Date().toISOString(), quotesCount);
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur live crypto" }, { status: 500 });
  }
}

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const db = getCryptoDb();
    let executeTrades = true;
    try {
      const body = await req.json();
      if (typeof body?.executeTrades === "boolean") executeTrades = body.executeTrades;
    } catch {
      // default true
    }

    const result = await runLiveAutoPilotCycle(db, { executeTrades, maxOpenPositions: 3 });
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

// Dashboard reads never acquire a cloud writer lock or persist equity marks.
// A deliberate refresh retains the existing fresh-quotes behavior.
const committedGet = withCommittedCryptoRoute(liveResponse);
const refreshedGet = withCryptoRoute(refreshHandler);
export const GET = (req: Request) => new URL(req.url).searchParams.get("refresh") === "1"
  ? refreshedGet(req) : committedGet(req);

export const POST = withCryptoRoute(POSTHandler, true);
