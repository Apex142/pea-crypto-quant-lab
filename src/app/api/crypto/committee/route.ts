import { withCryptoState } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { buildScienceSnapshot } from "@/lib/crypto/analysis";
import { runCryptoCodexCommittee } from "@/lib/crypto/ai/crypto-committee";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  const auth = verifyMutationRequest(req);
  if (!auth.ok) {
    return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });
  }

  const encoder = new TextEncoder();
  let assetKey = "";
  try {
    const body = await req.json();
    assetKey = typeof body?.assetKey === "string" ? body.assetKey : "";
  } catch {
    // ignore
  }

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
        const output = await withCryptoState(async () => {
        await hydrateCryptoDbFromCloud();
        const db = getCryptoDb();
        const snapshot = buildScienceSnapshot(db, assetKey);
        if (!snapshot) throw new Error("Historique insuffisant pour cette crypto : synchronise d'abord.");

        const sym = snapshot.symbol.toUpperCase();
        const newsItems = db
          .prepare(
            `SELECT title, source, published_at AS publishedAt, summary
             FROM crypto_news_items
             WHERE related_symbols = '' OR (',' || related_symbols || ',') LIKE ? OR related_symbols LIKE '%BTC%'
             ORDER BY published_at DESC LIMIT 20`
          )
          .all(`%,${sym},%`) as Array<{ title: string; source: string; publishedAt: string; summary: string }>;

        const macroRows = db
          .prepare(
            `SELECT series_id, value FROM crypto_macro_snapshots m
             WHERE observed_at = (SELECT MAX(observed_at) FROM crypto_macro_snapshots m2 WHERE m2.series_id = m.series_id)`
          )
          .all() as Array<{ series_id: string; value: number }>;
        const macro: Record<string, number> = {};
        for (const m of macroRows) macro[m.series_id] = m.value;

        const der = db
          .prepare("SELECT funding_rate, open_interest_usd FROM crypto_derivatives WHERE asset_key = ? ORDER BY observed_at DESC LIMIT 1")
          .get(assetKey) as { funding_rate: number | null; open_interest_usd: number | null } | undefined;
        const cfg = db.prepare("SELECT value FROM crypto_config WHERE key = 'codex_model'").get() as { value: string } | undefined;

        const result = await runCryptoCodexCommittee(
          db,
          {
            snapshot,
            newsItems,
            macro,
            derivatives: der ? { fundingRate: der.funding_rate, openInterestUsd: der.open_interest_usd } : null,
            model: cfg?.value,
          },
          (p) => send("progress", p)
        );
        await persistCryptoDbToCloud(db);
        return result;
        }, true);
        send("result", output);
      } catch (err) {
        send("error", { error: err instanceof Error ? err.message : "Erreur Comité Crypto" });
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
