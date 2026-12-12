import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { tryAcquireCloudCycleLease } from "@/lib/crypto/db/pg-pool";
import { runAutonomousAiTradingCycle } from "@/lib/crypto/ai/autonomous-agent";
import { getAutonomousControlState, setAutonomousControlState } from "@/lib/crypto/ai/autonomous-state";
import { verifyCronRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 24/7 Cloud Autonomous Cron Endpoint for Vercel + Neon/Supabase Postgres.
 * Respects the persisted ON/OFF switch (`autonomous_enabled`) and cadence saved in Neon,
 * so closing the browser tab NEVER stops the agent once started, and clicking Pause stops it.
 */
export async function GET(req: Request) {
  try {
    const authCheck = verifyCronRequest(req);
    if (!authCheck.ok) {
      return NextResponse.json({ error: authCheck.error }, { status: authCheck.status ?? 401 });
    }
    const url = new URL(req.url);
    const force = url.searchParams.get("force") === "1" && authCheck.forceAllowed;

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
        ...(authCheck.authWarning ? { authWarning: authCheck.authWarning } : {}),
      });
    }

    if (!force && control.lastRunAt) {
      const elapsedMin = (Date.now() - new Date(control.lastRunAt).getTime()) / 60_000;
      const jitterTolerance = Math.min(2.0, control.cadenceMin * 0.25);
      const minWait = Math.max(1, control.cadenceMin - jitterTolerance);
      if (Number.isFinite(elapsedMin) && elapsedMin < minWait) {
        const nextRunAt = new Date(new Date(control.lastRunAt).getTime() + control.cadenceMin * 60_000).toISOString();
        return NextResponse.json({
          ok: true,
          skipped: true,
          reason: `Cadence respectée (${elapsedMin.toFixed(1)} min < ${control.cadenceMin} min).`,
          nextRunAt,
          control,
          hydration,
        });
      }
    }

    let fenceToken: number | undefined;
    if (!force) {
      const lease = await tryAcquireCloudCycleLease(75, "cron");
      if (!lease.acquired) {
        return NextResponse.json({
          ok: true,
          skipped: true,
          reason: "Cycle déjà en cours sur un autre worker cloud (verrou distribué actif).",
          control,
          hydration,
        });
      }
      fenceToken = lease.fenceToken;
    }

    const preferredBrain =
      control.brain === "QUANT"
        ? "QUANT"
        : process.env.GEMINI_API_KEY?.trim()
        ? "GEMINI"
        : control.brain === "CODEX"
        ? "CODEX"
        : "AUTO";

    const report = await runAutonomousAiTradingCycle(db, { preferredBrain });
    const nowIso = new Date().toISOString();
    const updatedControl = setAutonomousControlState(db, {
      lastRunAt: nowIso,
      lastSignals: report.signals,
    });
    const persisted = await persistCryptoDbToCloud(db, fenceToken);
    const nextRunAt = new Date(Date.now() + updatedControl.cadenceMin * 60_000).toISOString();

    return NextResponse.json({
      ok: true,
      skipped: false,
      hydration,
      persisted,
      control: updatedControl,
      nextRunAt,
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

export const POST = GET;
