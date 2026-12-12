import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import {
  getCloudSyncDiagnostics,
  hydrateCryptoDbFromCloud,
  persistCryptoDbToCloud,
} from "@/lib/crypto/db/cloud-sync";
import { resetPaperPortfolio } from "@/lib/crypto/execution/paper-engine";
import { runAutonomousAiTradingCycle } from "@/lib/crypto/ai/autonomous-agent";
import {
  AutonomousBrainMode,
  getAutonomousControlState,
  getPersistedScannerSignals,
  setAutonomousControlState,
} from "@/lib/crypto/ai/autonomous-state";
import { trainOnlineMlModel } from "@/lib/crypto/quant/online-ml";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function loadRecentCycles(db: ReturnType<typeof getCryptoDb>) {
  return db
    .prepare("SELECT * FROM paper_ai_agent_cycles ORDER BY id DESC LIMIT 15")
    .all()
    .map((r: unknown) => {
      const row = r as Record<string, unknown>;
      return {
        ...row,
        decisions: typeof row.decisions_json === "string" ? JSON.parse(row.decisions_json) : [],
        actions: typeof row.actions_json === "string" ? JSON.parse(row.actions_json) : [],
      };
    });
}

function serializeMlSummary(ml: ReturnType<typeof trainOnlineMlModel>) {
  return {
    modelVersion: ml.modelVersion,
    promotionStatus: ml.promotionStatus,
    promotionReason: ml.promotionReason,
    oosMetrics: ml.oosMetrics,
    trainedSamples: ml.trainedSamples,
    totalRecorded: ml.totalRecorded,
    liveAccuracyPct: ml.liveAccuracyPct,
    mistakesCount: ml.mistakesCount,
    featureWeights: ml.featureWeights,
    recentMistakes: ml.recentMistakes,
  };
}

export async function GET() {
  try {
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const ml = trainOnlineMlModel(db);
    return NextResponse.json({
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
      controlState: getAutonomousControlState(db),
      lastSignals: getPersistedScannerSignals(db),
      cloudSync: getCloudSyncDiagnostics(),
      cycles: loadRecentCycles(db),
      mlSummary: serializeMlSummary(ml),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur état agent autonome" },
      { status: 500 }
    );
  }
}

/**
 * Persists ON/OFF autonomous toggle, brain mode, and cadence to SQLite + Neon Postgres
 * so closing the browser tab NEVER turns off the 24/7 autonomous agent.
 */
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
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });
  }

  let preferredBrain: AutonomousBrainMode = "AUTO";
  let startFresh100 = false;
  let enableAutonomous: boolean | undefined;
  let cadenceMin: number | undefined;

  try {
    const body = await req.json();
    if (["AUTO", "CODEX", "GEMINI", "QUANT"].includes(body?.preferredBrain)) {
      preferredBrain = body.preferredBrain;
    }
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
          setAutonomousControlState(db, {
            enabled: enableAutonomous,
            brain: preferredBrain,
            cadenceMin,
          });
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

        const cloudRes = await persistCryptoDbToCloud(db);
        if (cloudRes.synced) {
          send("progress", {
            step: "cloud_sync",
            detail: "Cloud Postgres synchronisé avec succès.",
            pct: 100,
          });
        } else if (process.env.VERCEL === "1") {
          send("progress", {
            step: "cloud_sync_warn",
            detail: `Cloud Postgres non synchronisé : ${cloudRes.error ?? "variable absente"}.`,
            pct: 100,
          });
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

        const ml = trainOnlineMlModel(db);
        send("result", {
          ...report,
          controlState,
          cloudSync: getCloudSyncDiagnostics(),
          equityHistory,
          cycles: loadRecentCycles(db),
          mlSummary: serializeMlSummary(ml),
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
