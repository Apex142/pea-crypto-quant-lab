import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { syncCryptoMacroAndOnChain, syncWatchlistMarketData } from "@/lib/crypto/providers/market";
import { syncCryptoNewsFeeds } from "@/lib/crypto/news/feeds";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  try {
    const db = getCryptoDb();
    let focus: string | undefined;
    try {
      const body = await req.json();
      if (typeof body?.assetKey === "string") focus = body.assetKey;
    } catch {
      // no body
    }
    const [market, macro, news] = await Promise.all([
      syncWatchlistMarketData(db, focus),
      syncCryptoMacroAndOnChain(db),
      syncCryptoNewsFeeds(db),
    ]);
    return NextResponse.json({ market, macro, news, syncedAt: new Date().toISOString() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur synchro crypto" }, { status: 500 });
  }
}
