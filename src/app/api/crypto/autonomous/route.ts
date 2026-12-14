import { withCryptoRoute, withCryptoState } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import type Database from "better-sqlite3";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { readCommittedCryptoSnapshot } from "@/lib/crypto/db/committed-snapshot";
import {
  getCloudSyncDiagnostics,
  resolvePostgresEnv,
} from "@/lib/crypto/db/cloud-sync";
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

function autonomousStatus(db: Database.Database, cloudSync = getCloudSyncDiagnostics()) {
  const ml = trainOnlineMlModel(db);
  const controlState = getAutonomousControlState(db);
  const proj = getPaperPortfolioProjection(db);
  const nextRunAt = controlState.enabled && controlState.lastRunAt
    ? new Date(new Date(controlState.lastRunAt).getTime() + controlState.cadenceMin * 60_000).toISOString()
    : null;
  return NextResponse.json({
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    localCodexAvailable: isLocalCodexAvailable(),
    controlState,
    nextRunAt,
    lastSignals: getPersistedScannerSignals(db),
    cloudSync,
    cycles: loadRecentAiCycles(db, 15),
    mlSummary: serializeMlSummary(ml),
    quantMetrics: computeLiveQuantMetrics(db, proj),
  });
}

const getLocalStatus = withCryptoRoute(async () => autonomousStatus(getCryptoDb()));

export async function GET(req: Request) {
  if (!resolvePostgresEnv()) return getLocalStatus(req);
  try {
    return await readCommittedCryptoSnapshot((db, lastHydratedUpdatedAt) =>
      autonomousStatus(db, { ...getCloudSyncDiagnostics(), lastHydratedUpdatedAt, lastError: null }),
    );
  } catch (error) {
    console.error("[crypto/autonomous] Lecture du snapshot impossible.", error instanceof Error ? error.name : "");
    return NextResponse.json({ error: "État crypto indisponible. Réessaie dans quelques secondes." }, { status: 503 });
  }
}

async function PATCHHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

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
    const env = resolvePostgresEnv();
    const cloud = env ? { synced: true, envKey: env.envKey } : { synced: false, error: "POSTGRES_URL / DATABASE_URL non configurée" };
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
        const result = await withCryptoState(async () => {
        const db = getCryptoDb();
        if (startFresh100) {
          send("progress", { step: "reset", detail: "Réinitialisation du portefeuille virtuel à 100,00 $ (partie double)...", pct: 5 });
          resetPaperPortfolio(db, 100);
        }
        if (typeof enableAutonomous === "boolean" || typeof cadenceMin === "number") {
          setAutonomousControlState(db, { enabled: enableAutonomous, brain: preferredBrain, cadenceMin });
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

        const ml = trainOnlineMlModel(db);
        return {
          ...report,
          controlState,
          equityHistory: loadEquityHistorySinceReset(db, 120),
          cycles: loadRecentAiCycles(db, 15),
          mlSummary: serializeMlSummary(ml),
          quantMetrics: computeLiveQuantMetrics(db, report.portfolio),
        };
        }, true);
        const cloudSync = getCloudSyncDiagnostics();
        if (cloudSync.configured) {
          send("progress", { step: "cloud_sync", detail: "Cloud Postgres synchronisé avec succès.", pct: 100 });
        } else if (process.env.VERCEL === "1") {
          send("progress", { step: "cloud_sync_warn", detail: "Cloud Postgres non synchronisé : variable absente.", pct: 100 });
        }
        send("result", { ...result, cloudSync });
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

export const PATCH = withCryptoRoute(PATCHHandler, true);
