import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { runAutonomousAiTradingCycle } from "@/lib/crypto/ai/autonomous-agent";
import { getAutonomousControlState, setAutonomousControlState } from "@/lib/crypto/ai/autonomous-state";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 24/7 Cloud Autonomous Cron Endpoint for Vercel + Neon/Supabase Postgres.
 * Respects the persisted ON/OFF switch (`autonomous_enabled`) and cadence saved in Neon,
 * so closing the browser tab NEVER stops the agent once started, and clicking Pause stops it.
 */
export async function GET(req: Request) {
  try {
    const cronSecret = process.env.CRON_SECRET?.trim();
    const url = new URL(req.url);
    const force = url.searchParams.get("force") === "1";

    if (cronSecret) {
      const auth = req.headers.get("authorization");
      const queryToken = url.searchParams.get("token");
      if (auth !== `Bearer ${cronSecret}` && queryToken !== cronSecret) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }

    const hydration = await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const control = getAutonomousControlState(db);

    if (!control.enabled && !force) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "Agent autonome en pause (clique Lancer l'Agent 100% Autonome dans l'app pour activer le H24).",
        control,
        hydration,
      });
    }

    if (!force && control.lastRunAt) {
      const elapsedMin = (Date.now() - new Date(control.lastRunAt).getTime()) / 60_000;
      if (Number.isFinite(elapsedMin) && elapsedMin < Math.max(1, control.cadenceMin - 0.4)) {
        return NextResponse.json({
          ok: true,
          skipped: true,
          reason: `Cadence respectée (${elapsedMin.toFixed(1)} min < ${control.cadenceMin} min).`,
          control,
          hydration,
        });
      }
    }

    const preferredBrain =
      control.brain === "QUANT"
        ? "QUANT"
        : process.env.GEMINI_API_KEY?.trim()
        ? "GEMINI"
        : "QUANT";

    const report = await runAutonomousAiTradingCycle(db, { preferredBrain });
    const updatedControl = setAutonomousControlState(db, {
      lastRunAt: new Date().toISOString(),
      lastSignals: report.signals,
    });
    const persisted = await persistCryptoDbToCloud(db);

    return NextResponse.json({
      ok: true,
      skipped: false,
      hydration,
      persisted,
      control: updatedControl,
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
