import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import {
  getCloudSyncDiagnostics,
  hydrateCryptoDbFromCloud,
  persistCryptoDbToCloud,
} from "@/lib/crypto/db/cloud-sync";
import { tryAcquireCloudCycleLease } from "@/lib/crypto/db/pg-pool";
import { getPaperPortfolioProjection, resetPaperPortfolio } from "@/lib/crypto/execution/paper-engine";
import { runAutonomousAiTradingCycle } from "@/lib/crypto/ai/autonomous-agent";
import {
  AutonomousBrainMode,
  getAutonomousControlState,
  getPersistedScannerSignals,
  setAutonomousControlState,
} from "@/lib/crypto/ai/autonomous-state";
import {
  loadEquityHistorySinceReset,
  loadRecentAiCycles,
  serializeMlSummary,
} from "@/lib/crypto/ai/cycle-repo";
import { trainOnlineMlModel } from "@/lib/crypto/quant/online-ml";
import { computeLiveQuantMetrics } from "@/lib/crypto/quant/portfolio-optimizer";
import { isLocalCodexAvailable } from "@/lib/crypto/ai/brains/codex-resolver";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const ml = trainOnlineMlModel(db);
    const controlState = getAutonomousControlState(db);
    const proj = getPaperPortfolioProjection(db);
    const nextRunAt =
      controlState.enabled && controlState.lastRunAt
        ? new Date(new Date(controlState.lastRunAt).getTime() + controlState.cadenceMin * 60_000).toISOString()
        : null;
    return NextResponse.json({
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
      localCodexAvailable: isLocalCodexAvailable(),
      controlState,
      nextRunAt,
      lastSignals: getPersistedScannerSignals(db),
      cloudSync: getCloudSyncDiagnostics(),
      cycles: loadRecentAiCycles(db, 15),
      mlSummary: serializeMlSummary(ml),
      quantMetrics: computeLiveQuantMetrics(db, proj),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur état agent autonome" },
      { status: 500 }
    );
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const body = (await req.json().catch(() => ({}))) as {
      enabled?: boolean;
      brain?: AutonomousBrainMode;
      cadenceMin?: number;
    };
    const controlState = setAutonomousControlState(db, {
      enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
      brain: body.brain,
      cadenceMin: typeof body.cadenceMin === "number" ? body.cadenceMin : undefined,
    });
    const cloud = await persistCryptoDbToCloud(db);
    return NextResponse.json({ ok: true, controlState, cloud });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur sauvegarde état autonome" },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const auth = verifyMutationRequest(req);
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

  let preferredBrain: AutonomousBrainMode = "AUTO";
  let startFresh100 = false;
  let enableAutonomous: boolean | undefined;
  let cadenceMin: number | undefined;
  try {
    const body = await req.json();
    if (["AUTO", "CODEX", "GEMINI", "QUANT"].includes(body?.preferredBrain)) preferredBrain = body.preferredBrain;
    if (body?.startFresh100 === true) startFresh100 = true;
    if (typeof body?.enableAutonomous === "boolean") enableAutonomous = body.enableAutonomous;
    if (typeof body?.cadenceMin === "number") cadenceMin = body.cadenceMin;
  } catch {
    // defaults
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false;
      const send = (event: string, data: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          closed = true;
        }
      };

      try {
        await hydrateCryptoDbFromCloud();
        const db = getCryptoDb();
        if (startFresh100) {
          send("progress", { step: "reset", detail: "Réinitialisation du portefeuille virtuel à 100,00 $ (partie double)...", pct: 5 });
          resetPaperPortfolio(db, 100);
        }
        if (typeof enableAutonomous === "boolean" || typeof cadenceMin === "number") {
          setAutonomousControlState(db, { enabled: enableAutonomous, brain: preferredBrain, cadenceMin });
        }

        let fenceToken: number | undefined;
        if (!startFresh100) {
          const lease = await tryAcquireCloudCycleLease(75, "ui");
          if (!lease.acquired) {
            send("error", { error: "Un cycle IA cloud est déjà en cours (verrou distribué actif — réessaie dans quelques secondes)." });
            return;
          }
          fenceToken = lease.fenceToken;
        }

        const report = await runAutonomousAiTradingCycle(db, {
          preferredBrain,
          onProgress: (ev) => send("progress", ev),
        });

        const controlState = setAutonomousControlState(db, {
          brain: preferredBrain,
          lastRunAt: new Date().toISOString(),
          lastSignals: report.signals,
        });

        const cloudRes = await persistCryptoDbToCloud(db, fenceToken);
        if (cloudRes.synced) {
          send("progress", { step: "cloud_sync", detail: "Cloud Postgres synchronisé avec succès.", pct: 100 });
        } else if (process.env.VERCEL === "1") {
          send("progress", { step: "cloud_sync_warn", detail: `Cloud Postgres non synchronisé : ${cloudRes.error ?? "variable absente"}.`, pct: 100 });
        }

        const ml = trainOnlineMlModel(db);
        send("result", {
          ...report,
          controlState,
          cloudSync: getCloudSyncDiagnostics(),
          equityHistory: loadEquityHistorySinceReset(db, 120),
          cycles: loadRecentAiCycles(db, 15),
          mlSummary: serializeMlSummary(ml),
          quantMetrics: computeLiveQuantMetrics(db, report.portfolio),
        });
      } catch (err) {
        send("error", { error: err instanceof Error ? err.message : "Erreur cycle agent autonome" });
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // already closed
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
