import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { runAutonomousAiTradingCycle } from "@/lib/crypto/ai/autonomous-agent";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 24/7 Cloud Autonomous Cron Endpoint for Vercel + Neon/Supabase Postgres.
 * Protected by optional CRON_SECRET (Bearer token sent automatically by Vercel Cron).
 */
export async function GET(req: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET?.trim();
    if (cronSecret) {
      const auth = req.headers.get("authorization");
      if (auth !== `Bearer ${cronSecret}`) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }

    const hydration = await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const report = await runAutonomousAiTradingCycle(db, {
      preferredBrain: process.env.GEMINI_API_KEY?.trim() ? "GEMINI" : "QUANT",
    });
    const persisted = await persistCryptoDbToCloud(db);

    return NextResponse.json({
      ok: true,
      hydration,
      persisted,
      cycleId: report.cycleId,
      brainUsed: report.brainUsed,
      regime: report.regime,
      ordersExecuted: report.ordersExecuted,
      equityUsd: report.portfolio.totalEquityUsd,
      mascotOneLiner: report.mascotOneLiner,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur Cron Autonome" },
      { status: 500 }
    );
  }
}
