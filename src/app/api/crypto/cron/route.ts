import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { tryAcquireCloudCycleLease } from "@/lib/crypto/db/pg-pool";
import { runAutonomousAiTradingCycle } from "@/lib/crypto/ai/autonomous-agent";
import { getAutonomousControlState, setAutonomousControlState } from "@/lib/crypto/ai/autonomous-state";
import { runFastSentinelCheck } from "@/lib/crypto/execution/fast-sentinel";
import { verifyCronRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * 24/7 Cloud Autonomous Cron Endpoint for Vercel + Neon/Supabase Postgres.
 * Supports:
 * - Full AI + ML cycle on cadence (3/5/15m)
 * - Ultra-fast Sentinel (`?mode=sentinel` or automatic between full cycles): 0 LLM quota,
 *   checks live stops (+1R breakeven / trailing / breach) & Black-Swan news shocks in ~1-2s!
 */
export async function GET(req: Request) {
  try {
    const authCheck = verifyCronRequest(req);
    if (!authCheck.ok) {
      return NextResponse.json({ error: authCheck.error }, { status: authCheck.status ?? 401 });
    }
    const url = new URL(req.url);
    const force = url.searchParams.get("force") === "1" && authCheck.forceAllowed;
    const sentinelOnly = url.searchParams.get("mode") === "sentinel";

    const lease = await tryAcquireCloudCycleLease(sentinelOnly ? 20 : 75, sentinelOnly ? "sentinel" : force ? "cron_force" : "cron");
    if (!lease.acquired) {
      return NextResponse.json({
        ok: true,
        skipped: true,
        reason: "Cycle ou sentinelle déjà en cours sur un autre worker cloud (verrou distribué actif).",
      });
    }
    const fenceToken = lease.fenceToken;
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

    const cloudEnabled = Boolean(process.env.DATABASE_URL?.trim() || process.env.POSTGRES_URL?.trim());

    if (sentinelOnly) {
      const sentinel = await runFastSentinelCheck(db);
      const persisted = sentinel.needsPersist ? await persistCryptoDbToCloud(db, fenceToken) : { synced: false };
      if (cloudEnabled && sentinel.needsPersist && !persisted.synced) {
        return NextResponse.json({ ok: false, error: "Persistance cloud Sentinel échouée", sentinel, persisted }, { status: 503 });
      }
      return NextResponse.json({ ok: true, skipped: false, sentinel, persisted, control, hydration });
    }

    if (!force && control.lastRunAt) {
      const elapsedMin = (Date.now() - new Date(control.lastRunAt).getTime()) / 60_000;
      const jitterTolerance = Math.min(2.0, control.cadenceMin * 0.25);
      const minWait = Math.max(1, control.cadenceMin - jitterTolerance);
      if (Number.isFinite(elapsedMin) && elapsedMin < minWait) {
        const sentinel = await runFastSentinelCheck(db);
        const persisted = sentinel.needsPersist ? await persistCryptoDbToCloud(db, fenceToken) : { synced: false };
        if (cloudEnabled && sentinel.needsPersist && !persisted.synced) {
          return NextResponse.json({ ok: false, error: "Persistance cloud Sentinel cadence échouée", sentinel, persisted }, { status: 503 });
        }
        const nextRunAt = new Date(new Date(control.lastRunAt).getTime() + control.cadenceMin * 60_000).toISOString();
        return NextResponse.json({
          ok: true,
          skipped: true,
          reason: `Cadence respectée (${elapsedMin.toFixed(1)} min < ${control.cadenceMin} min) — Sentinel rapide exécuté.`,
          nextRunAt,
          sentinel,
          persisted,
          control,
          hydration,
        });
      }
    }

    const preferredBrain =
      control.brain === "QUANT" || control.brain === "CODEX" || control.brain === "GEMINI"
        ? control.brain
        : process.env.GEMINI_API_KEY?.trim()
        ? "GEMINI"
        : "AUTO";

    const report = await runAutonomousAiTradingCycle(db, { preferredBrain });
    const nowIso = new Date().toISOString();
    const updatedControl = setAutonomousControlState(db, {
      lastRunAt: nowIso,
      lastSignals: report.signals,
    });
    const persisted = await persistCryptoDbToCloud(db, fenceToken);
    if (cloudEnabled && !persisted.synced) {
      return NextResponse.json({ ok: false, error: "Persistance cloud du cycle échouée", persisted, cycleId: report.cycleId }, { status: 503 });
    }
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
