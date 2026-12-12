import { NextRequest, NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud } from "@/lib/crypto/db/cloud-sync";
import {
  loadCachedSocialMoodSnapshot,
  syncSocialMoodAndCrowdPositioning,
} from "@/lib/crypto/news/social-mood";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/crypto/social?refresh=1
 * Serves live 100% free zero-account Social Mood (Mastodon + Reddit + HackerNews + CoinGecko Trending
 * + Binance Futures Crowd L/S & Top-Trader Positioning + Mempool congestion).
 */
export async function GET(req: NextRequest) {
  try {
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const forceRefresh = req.nextUrl.searchParams.get("refresh") === "1";
    const cached = loadCachedSocialMoodSnapshot(db);
    const ageMin = cached ? (Date.now() - Date.parse(cached.observedAt)) / 60_000 : 999;

    const snapshot = forceRefresh || !cached || ageMin > 10
      ? await syncSocialMoodAndCrowdPositioning(db)
      : cached;

    return NextResponse.json({ ok: true, snapshot });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur lecture mood réseaux sociaux" },
      { status: 500 }
    );
  }
}
