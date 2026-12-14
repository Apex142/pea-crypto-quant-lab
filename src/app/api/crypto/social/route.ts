import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextRequest, NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { hydrateCryptoDbFromCloud } from "@/lib/crypto/db/cloud-sync";
import {
  loadCachedSocialMoodSnapshot,
  syncSocialMoodAndCrowdPositioning,
} from "@/lib/crypto/news/social-mood";
import { syncCryptoNewsFeeds } from "@/lib/crypto/news/feeds";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

let lastForcedRefreshMs = 0;

/**
 * GET /api/crypto/social?refresh=1
 * Serves live 100% free zero-account Social Mood + accumulated Crypto News (14 feeds) + Macro snapshots.
 */
async function GETHandler(req: NextRequest) {
  try {
    await hydrateCryptoDbFromCloud();
    const db = getCryptoDb();
    const wantRefresh = req.nextUrl.searchParams.get("refresh") === "1";
    const cached = loadCachedSocialMoodSnapshot(db);
    const parsedTs = cached ? Date.parse(cached.observedAt) : NaN;
    const ageMin = Number.isFinite(parsedTs) ? (Date.now() - parsedTs) / 60_000 : 999;
    const cacheInvalidOrStale = !cached || !Number.isFinite(ageMin) || ageMin < -5 || ageMin > 20;
    const canForce = wantRefresh && Date.now() - lastForcedRefreshMs >= 20_000;

    let snapshot = cached;
    if (canForce || cacheInvalidOrStale) {
      if (wantRefresh) lastForcedRefreshMs = Date.now();
      const newsCapped = syncCryptoNewsFeeds(db);
      const [soc] = await Promise.allSettled([syncSocialMoodAndCrowdPositioning(db), newsCapped]);
      if (soc.status === "fulfilled") snapshot = soc.value;
    }

    const recentNews = db
      .prepare(
        `SELECT id, title, url, source, published_at, related_symbols, classification, sentiment_score
         FROM crypto_news_items ORDER BY published_at DESC, id DESC LIMIT 35`
      )
      .all();

    const totalNewsCount = (db.prepare("SELECT COUNT(*) as c FROM crypto_news_items").get() as { c: number })?.c ?? 0;

    const macroRows = db
      .prepare(
        `SELECT m.series_id, m.value, m.unit, m.source, m.observed_at
         FROM crypto_macro_snapshots m
         INNER JOIN (SELECT series_id, MAX(observed_at) AS max_obs FROM crypto_macro_snapshots GROUP BY series_id) latest
         ON m.series_id = latest.series_id AND m.observed_at = latest.max_obs
         ORDER BY m.series_id ASC`
      )
      .all();

    return NextResponse.json({ ok: true, snapshot, recentNews, totalNewsCount, macroRows });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur lecture mood réseaux sociaux" },
      { status: 500 }
    );
  }
}

export const GET = withCryptoRoute(GETHandler, true);
