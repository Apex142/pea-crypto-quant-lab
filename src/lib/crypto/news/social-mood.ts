import crypto from "crypto";
import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import {
  aggregateSocialMoodAndPositioning,
  CrowdPositioningInput,
  scoreSingleSocialPost,
  SocialMoodScoreSummary,
} from "./social-sentiment-scorer";
import { fetchAllFreeSocialSources } from "./social-sources";

export interface SocialReactionItem {
  source: string;
  kind?: "reaction" | "post" | "discussion";
  text: string;
  contextTitle?: string;
  url?: string;
  author?: string;
  engagement?: number;
  sentiment?: "BULL" | "BEAR" | "HYPE" | "NEUTRAL";
  polarity?: number;
  seenAt?: string;
}

export interface SocialMoodSnapshot {
  observedAt: string;
  summary: SocialMoodScoreSummary;
  reactionBreakdown?: { bull: number; bear: number; hype: number; neutral: number };
  trendingCoins: Array<{ symbol: string; name: string; rank: number | null; priceChg24hPct: number | null }>;
  positioning: CrowdPositioningInput & { mempoolFastFeeSatVb: number | null };
  topSocialHeadlines: SocialReactionItem[];
  sourcesOk: string[];
  sourcesFailed: string[];
}

function classifyReaction(text: string): { sentiment: "BULL" | "BEAR" | "HYPE" | "NEUTRAL"; polarity: number } {
  const s = scoreSingleSocialPost(text);
  const sentiment =
    s.hype >= 0.4 ? "HYPE" : s.polarity >= 0.15 ? "BULL" : s.polarity <= -0.15 ? "BEAR" : "NEUTRAL";
  return { sentiment, polarity: Number(s.polarity.toFixed(2)) };
}

/**
 * 100% Free, Zero-Account Social Mood, News-Reactions & Crowd Positioning Aggregator (<= 200 lines):
 * Aggregates 10 free live sources (HN news comments, Mastodon BTC/ETH/SOL/Crypto, Reddit, Lemmy,
 * CoinGecko Trending, Binance Futures L/S + Taker, Mempool) and accumulates up to 60 reactions over time.
 */
export async function syncSocialMoodAndCrowdPositioning(db: Database.Database): Promise<SocialMoodSnapshot> {
  const { posts, trendingCoins, positioning, sourcesOk, sourcesFailed } = await fetchAllFreeSocialSources();
  const fetchedAt = new Date().toISOString();
  const prevSnap = loadCachedSocialMoodSnapshot(db);

  const seenHeadlines = new Set<string>();
  const topSocialHeadlines: SocialReactionItem[] = [];
  const pushUnique = (item: SocialReactionItem) => {
    const clean = item.text.slice(0, 180).trim();
    const k = clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").slice(0, 56);
    if (!k || seenHeadlines.has(k) || topSocialHeadlines.length >= 60) return;
    seenHeadlines.add(k);
    const cls = item.sentiment ? { sentiment: item.sentiment, polarity: item.polarity ?? 0 } : classifyReaction(clean);
    topSocialHeadlines.push({ ...item, text: clean, sentiment: cls.sentiment, polarity: cls.polarity, seenAt: item.seenAt ?? fetchedAt });
  };

  // Interleave fresh reactions across all platforms (up to 12 per source), prioritizing real news reactions first
  const bySrc = new Map<string, number>();
  for (const p of posts) {
    const cnt = bySrc.get(p.source) ?? 0;
    if (cnt >= 12) continue;
    bySrc.set(p.source, cnt + 1);
    pushUnique({
      source: p.source, kind: p.kind, text: p.text, contextTitle: p.contextTitle,
      url: p.url, author: p.author, engagement: p.engagement, seenAt: fetchedAt,
    });
  }
  for (const old of prevSnap?.topSocialHeadlines ?? []) pushUnique(old);

  const reactionBreakdown = { bull: 0, bear: 0, hype: 0, neutral: 0 };
  for (const r of topSocialHeadlines) {
    if (r.sentiment === "BULL") reactionBreakdown.bull++;
    else if (r.sentiment === "BEAR") reactionBreakdown.bear++;
    else if (r.sentiment === "HYPE") reactionBreakdown.hype++;
    else reactionBreakdown.neutral++;
  }

  const summary = aggregateSocialMoodAndPositioning(posts, positioning, trendingCoins.length);
  const snapshot: SocialMoodSnapshot = {
    observedAt: fetchedAt, summary, reactionBreakdown, trendingCoins, positioning, topSocialHeadlines, sourcesOk, sourcesFailed,
  };
  if (sourcesOk.length === 0) return prevSnap ?? snapshot;

  try {
    withCryptoTransaction(db, () => {
      db.prepare(
        `INSERT INTO crypto_config (key, value, updated_at) VALUES ('social_mood_snapshot', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      ).run(JSON.stringify(snapshot), fetchedAt);

      const insMacro = db.prepare(
        `INSERT INTO crypto_macro_snapshots
         (series_id, observed_at, available_at, value, unit, source, fetched_at, payload_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(series_id, observed_at, source) DO UPDATE SET
           value = excluded.value, fetched_at = excluded.fetched_at, payload_sha256 = excluded.payload_sha256`
      );
      const sha = (payload: unknown) => crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
      insMacro.run("CRYPTO_SOCIAL_MOOD", fetchedAt, fetchedAt, summary.moodScore, "score", "social_composite", fetchedAt, sha(summary));
      if (positioning.btcGlobalLsRatio !== null) insMacro.run("CRYPTO_CROWD_LS_RATIO", fetchedAt, fetchedAt, positioning.btcGlobalLsRatio, "ratio", "binance_futures", fetchedAt, sha({ k: "gLs", v: positioning.btcGlobalLsRatio }));
      if (positioning.btcTopTraderLsRatio !== null) insMacro.run("CRYPTO_TOP_TRADER_LS", fetchedAt, fetchedAt, positioning.btcTopTraderLsRatio, "ratio", "binance_futures", fetchedAt, sha({ k: "tLs", v: positioning.btcTopTraderLsRatio }));
      if (positioning.btcTakerBuySellRatio !== null) insMacro.run("CRYPTO_TAKER_BUY_SELL", fetchedAt, fetchedAt, positioning.btcTakerBuySellRatio, "ratio", "binance_futures", fetchedAt, sha({ k: "taker", v: positioning.btcTakerBuySellRatio }));
    });
  } catch {
    // Non-fatal: still return live snapshot even if persistence fails
  }

  return snapshot;
}

export function loadCachedSocialMoodSnapshot(db: Database.Database): SocialMoodSnapshot | null {
  try {
    const row = db.prepare("SELECT value FROM crypto_config WHERE key = 'social_mood_snapshot'").get() as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as SocialMoodSnapshot) : null;
  } catch {
    return null;
  }
}
