import { NextResponse } from "next/server";
import { z } from "zod";
import { getCryptoDb, withCryptoTransaction } from "@/lib/crypto/db/client";
import {
  fetchCryptoDailyBars,
  syncCryptoDerivatives,
  upsertCryptoAssetAndWatchlist,
  upsertCryptoBars,
} from "@/lib/crypto/providers/market";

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

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const db = getCryptoDb();

    if (body?.action === "remove") {
      const { assetKey } = RemoveSchema.parse(body);
      withCryptoTransaction(db, () => {
        db.prepare("DELETE FROM crypto_watchlist WHERE asset_key = ?").run(assetKey);
      });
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
    return NextResponse.json({ ok: true, barsInserted: inserted, source: bars[0]?.source ?? null });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur watchlist" }, { status: 400 });
  }
}
