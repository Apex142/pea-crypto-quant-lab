import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getCryptoDb, withCryptoTransaction } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import {
  fetchCryptoDailyBars,
  syncCryptoDerivatives,
  upsertCryptoAssetAndWatchlist,
  upsertCryptoBars,
} from "@/lib/crypto/providers/market";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";

const AddSchema = z.object({
  action: z.literal("add"),
  item: z.object({
    assetKey: z.string().min(3).max(200),
    symbol: z.string().min(1).max(30),
    name: z.string().min(1).max(120),
    coingeckoId: z.string().nullable(),
    binanceSymbol: z.string().nullable(),
    yahooSymbol: z.string().nullable(),
    marketCapRank: z.number().nullable(),
    lastPriceUsd: z.number().nullable(),
    priceChange24hPct: z.number().nullable(),
    volume24hUsd: z.number().nullable(),
    marketCapUsd: z.number().nullable(),
  }),
});
const RemoveSchema = z.object({ action: z.literal("remove"), assetKey: z.string().min(3) });

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const body = await req.json();
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();

    if (body?.action === "remove") {
      const { assetKey } = RemoveSchema.parse(body);
      withCryptoTransaction(db, () => {
        db.prepare("DELETE FROM crypto_watchlist WHERE asset_key = ?").run(assetKey);
      });
      await persistCryptoDbToCloud(db);
      return NextResponse.json({ ok: true });
    }

    const { item } = AddSchema.parse(body);
    upsertCryptoAssetAndWatchlist(db, item, true);
    // Immediately fetch on-demand history for this asset only
    const bars = await fetchCryptoDailyBars({
      binanceSymbol: item.binanceSymbol,
      yahooSymbol: item.yahooSymbol,
      coingeckoId: item.coingeckoId,
      limit: 1000,
    });
    const inserted = upsertCryptoBars(db, item.assetKey, "1d", bars);
    await syncCryptoDerivatives(db, item.assetKey, item.binanceSymbol);
    await persistCryptoDbToCloud(db);
    return NextResponse.json({ ok: true, barsInserted: inserted, source: bars[0]?.source ?? null });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur watchlist" }, { status: 400 });
  }
}

export const POST = withCryptoRoute(POSTHandler, true);
