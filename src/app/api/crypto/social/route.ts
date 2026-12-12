import { NextRequest, NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud } from "@/lib/crypto/db/cloud-sync";
import {
  loadCachedSocialMoodSnapshot,
  syncSocialMoodAndCrowdPositioning,
} from "@/lib/crypto/news/social-mood";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

let lastForcedRefreshMs = 0;

/**
 * GET /api/crypto/social?refresh=1
 * Serves live 100% free zero-account Social Mood (Mastodon + Reddit + HackerNews + CoinGecko Trending
 * + Binance Futures Crowd L/S & Top-Trader Positioning + Mempool congestion).
 */
export async function GET(req: NextRequest) {
  try {
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const wantRefresh = req.nextUrl.searchParams.get("refresh") === "1";
    const cached = loadCachedSocialMoodSnapshot(db);
    const parsedTs = cached ? Date.parse(cached.observedAt) : NaN;
    const ageMin = Number.isFinite(parsedTs) ? (Date.now() - parsedTs) / 60_000 : 999;
    const cacheInvalidOrStale = !cached || !Number.isFinite(ageMin) || ageMin < -5 || ageMin > 10;
    const canForce = wantRefresh && Date.now() - lastForcedRefreshMs >= 30_000;

    let snapshot = cached;
    if (canForce || cacheInvalidOrStale) {
      if (wantRefresh) lastForcedRefreshMs = Date.now();
      snapshot = await syncSocialMoodAndCrowdPositioning(db);
    }

    return NextResponse.json({ ok: true, snapshot });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur lecture mood réseaux sociaux" },
      { status: 500 }
    );
  }
}
