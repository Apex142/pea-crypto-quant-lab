import { withPeaState } from "@/lib/db/pea-state";
import { NextResponse } from "next/server";
import { getDb } from "@/lib/db/client";
import { getLatestPrice, getPriceSeries } from "@/lib/data/market";
import { evaluateRegimeSeries } from "@/lib/strategy/v6-engine";
import { computeLogicalSchedule } from "@/lib/strategy/schedule";
import { runHardenedCodexCommittee } from "@/lib/ai/codex-runner";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const auth = verifyMutationRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });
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
        let pendingResult: unknown;
        await withPeaState(async () => {
        const db = getDb();
        const cfgRows = db.prepare("SELECT key, value FROM protocol_config").all() as Array<{
          key: string;
          value: string;
        }>;
        const cfg: Record<string, string> = {};
        for (const r of cfgRows) cfg[r.key] = r.value;

        const signalSeries = getPriceSeries(db, "ESE.PA", 500);
        const regimeEval = evaluateRegimeSeries(signalSeries.map((s) => s.close));

        const newsRows = db
          .prepare(
            `SELECT title, source, source_tier AS tier, published_at AS publishedAt, summary
             FROM news_items
             ORDER BY published_at DESC, id DESC
             LIMIT 20`
          )
          .all() as Array<{
          title: string;
          source: string;
          tier: string;
          publishedAt: string;
          summary: string;
        }>;

        const macroRows = db
          .prepare(
            `SELECT series_id, value FROM macro_series
             WHERE (series_id, obs_date) IN (
               SELECT series_id, MAX(obs_date) FROM macro_series GROUP BY series_id
             )`
          )
          .all() as Array<{ series_id: string; value: number }>;
        const macroSummary: Record<string, number> = {};
        for (const m of macroRows) macroSummary[m.series_id] = m.value;

        const lastEmo = db
          .prepare(
            "SELECT fear_score AS fear, euphoria_score AS euphoria, impulse_score AS impulse FROM emotional_checkins ORDER BY id DESC LIMIT 1"
          )
          .get() as { fear: number; euphoria: number; impulse: number } | undefined;

        const lastCycle = db
          .prepare("SELECT id FROM decision_cycles ORDER BY id DESC LIMIT 1")
          .get() as { id: number } | undefined;

        const macroEvents = db
          .prepare("SELECT event_type, event_timestamp_utc, title FROM macro_events ORDER BY event_timestamp_utc ASC LIMIT 10")
          .all() as Array<{ event_type: string; event_timestamp_utc: string; title: string }>;
        const vix = getLatestPrice(db, "^VIX")?.close ?? null;
        const vix3m = getLatestPrice(db, "^VIX3M")?.close ?? null;
        const wpeaPrice = getLatestPrice(db, "WPEA.PA")?.close ?? 6.71;
        const cl2Price = getLatestPrice(db, "CL2.PA")?.close ?? 28.6;
        const todayIso = new Date().toISOString().slice(0, 10);
        const sched = computeLogicalSchedule({
          todayIso,
          regime: regimeEval.regime,
          rv20Triggered: regimeEval.rv20Triggered,
          vixRatio: vix && vix3m ? vix / vix3m : null,
          phase0GatePassed: cfg.phase0_gate_passed === "1",
          upcomingEvents: macroEvents,
        });

        const result = await runHardenedCodexCommittee(
          db,
          {
            decisionCycleId: lastCycle?.id ?? null,
            regimeState: regimeEval.regime,
            glidepathTier: cfg.glidepath_tier ?? "A",
            phase0GatePassed: cfg.phase0_gate_passed === "1",
            signalRatio: regimeEval.ratio,
            rv20: regimeEval.rv20Annualized,
            emotionalScores: lastEmo ?? null,
            newsItems: newsRows,
            macroSummary,
            scheduleContext: {
              todayIso,
              todayStatus: sched.todayStatus,
              nextBuyDateLabel: sched.nextBuyWindow.dateLabel,
              wpeaPrice,
              cl2Price,
              vix,
              vix3m,
            },
            model: cfg.codex_model ?? "gpt-5.6-sol",
          },
          (progress) => send("progress", progress)
        );

        pendingResult = ( result);
        }, true);
        send("result", pendingResult);
      } catch (err) {
        send("error", { error: err instanceof Error ? err.message : "Erreur Comité IA Codex" });
      } finally {
        closed = true;
        try {
          controller.close();
        } catch {
          // ignore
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
