import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud, persistCryptoDbToCloud } from "@/lib/crypto/db/cloud-sync";
import { syncCryptoMacroAndOnChain, syncWatchlistMarketData } from "@/lib/crypto/providers/market";
import { syncCryptoNewsFeeds } from "@/lib/crypto/news/feeds";
import { verifyMutationRequest } from "@/lib/security/api-auth";

export const dynamic = "force-dynamic";

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    await hydrateCryptoDbFromCloud();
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
    await persistCryptoDbToCloud(db);
    return NextResponse.json({ market, macro, news, syncedAt: new Date().toISOString() });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur synchro crypto" }, { status: 500 });
  }
}

export const POST = withCryptoRoute(POSTHandler, true);
