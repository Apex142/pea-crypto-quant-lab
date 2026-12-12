import crypto from "crypto";
import Database from "better-sqlite3";
import Parser from "rss-parser";
import { withCryptoTransaction } from "../db/client";
import {
  aggregateSocialMoodAndPositioning,
  CrowdPositioningInput,
  RawSocialPost,
  SocialMoodScoreSummary,
} from "./social-sentiment-scorer";

export interface SocialMoodSnapshot {
  observedAt: string;
  summary: SocialMoodScoreSummary;
  trendingCoins: Array<{ symbol: string; name: string; rank: number | null; priceChg24hPct: number | null }>;
  positioning: CrowdPositioningInput & { mempoolFastFeeSatVb: number | null };
  topSocialHeadlines: Array<{ source: string; text: string; seenAt?: string }>;
  sourcesOk: string[];
  sourcesFailed: string[];
}

const rssParser = new Parser({ timeout: 4500, headers: { "User-Agent": "Mozilla/5.0 (compatible; QuantResearch/1.0)" } });

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim().slice(0, 260);
}

async function fetchJsonSafe<T>(url: string, timeoutMs = 4500): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "PeaCryptoQuantLab/6.2 (public-research)" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/**
 * 100% Free, Zero-Account Social Mood & Crowd Positioning Aggregator (<= 200 lines):
 * - Mastodon public streams (#bitcoin & #crypto)
 * - Hacker News Algolia live crypto discussions (with upvote engagement)
 * - Reddit Crypto crowd via Google News RSS proxy
 * - CoinGecko Trending retail search attention
 * - Binance Public Futures positioning (Global L/S, Top-Trader L/S, Taker Buy/Sell)
 * - Mempool.space Bitcoin on-chain congestion fee
 */
export async function syncSocialMoodAndCrowdPositioning(db: Database.Database): Promise<SocialMoodSnapshot> {
  const now = new Date().toISOString();
  const nowMs = Date.now();
  const posts: RawSocialPost[] = [];
  const sourcesOk: string[] = [];
  const sourcesFailed: string[] = [];
  const trendingCoins: SocialMoodSnapshot["trendingCoins"] = [];

  const [mastoBtc, mastoCrypto, hnData, cgTrend, redditFeed, btcGlobal, btcTop, btcTaker, ethGlobal, ethTop, mempool] =
    await Promise.all([
      fetchJsonSafe<Array<{ content?: string; created_at?: string; favourites_count?: number; reblogs_count?: number; account?: { acct?: string } }>>(
        "https://mastodon.social/api/v1/timelines/tag/bitcoin?limit=20"
      ),
      fetchJsonSafe<Array<{ content?: string; created_at?: string; favourites_count?: number; reblogs_count?: number; account?: { acct?: string } }>>(
        "https://mastodon.social/api/v1/timelines/tag/crypto?limit=20"
      ),
      fetchJsonSafe<{ hits?: Array<{ title?: string; created_at?: string; points?: number; author?: string }> }>(
        "https://hn.algolia.com/api/v1/search_by_date?query=bitcoin+OR+ethereum+OR+solana+OR+crypto&tags=story&hitsPerPage=15"
      ),
      fetchJsonSafe<{ coins?: Array<{ item?: { symbol?: string; name?: string; market_cap_rank?: number; data?: { price_change_percentage_24h?: { usd?: number } } } }> }>(
        "https://api.coingecko.com/api/v3/search/trending"
      ),
      rssParser.parseURL("https://news.google.com/rss/search?q=site:reddit.com/r/CryptoCurrency+OR+site:reddit.com/r/Bitcoin+when:2d&hl=en-US&gl=US&ceid=US:en").catch(() => null),
      fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=15m&limit=1"),
      fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=BTCUSDT&period=15m&limit=1"),
      fetchJsonSafe<Array<{ buySellRatio?: string }>>("https://fapi.binance.com/futures/data/takerlongshortRatio?symbol=BTCUSDT&period=15m&limit=1"),
      fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=ETHUSDT&period=15m&limit=1"),
      fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=ETHUSDT&period=15m&limit=1"),
      fetchJsonSafe<{ fastestFee?: number }>("https://mempool.space/api/v1/fees/recommended"),
    ]);

  const addMasto = (arr: typeof mastoBtc, label: string) => {
    if (Array.isArray(arr) && arr.length > 0) {
      sourcesOk.push(label);
      for (const m of arr) {
        const text = stripHtml(m.content ?? "");
        if (!text) continue;
        const ageH = m.created_at ? Math.max(0, (nowMs - Date.parse(m.created_at)) / 3_600_000) : 2;
        posts.push({ source: "Mastodon", text, ageHours: ageH, engagement: (m.favourites_count ?? 0) + (m.reblogs_count ?? 0) * 2, author: m.account?.acct });
      }
    } else sourcesFailed.push(label);
  };
  addMasto(mastoBtc, "Mastodon #bitcoin");
  addMasto(mastoCrypto, "Mastodon #crypto");

  if (hnData?.hits?.length) {
    sourcesOk.push("HackerNews");
    for (const h of hnData.hits) {
      if (!h.title) continue;
      const ageH = h.created_at ? Math.max(0, (nowMs - Date.parse(h.created_at)) / 3_600_000) : 12;
      posts.push({ source: "HackerNews", text: h.title.slice(0, 220), ageHours: ageH, engagement: h.points ?? 1, author: h.author });
    }
  } else sourcesFailed.push("HackerNews");

  if (redditFeed?.items?.length) {
    sourcesOk.push("Reddit Crowd");
    for (const r of redditFeed.items.slice(0, 20)) {
      if (!r.title) continue;
      const ageH = r.isoDate ? Math.max(0, (nowMs - Date.parse(r.isoDate)) / 3_600_000) : 10;
      posts.push({ source: "Reddit", text: stripHtml(r.title), ageHours: ageH, engagement: 5 });
    }
  } else sourcesFailed.push("Reddit Crowd");

  if (cgTrend?.coins?.length) {
    sourcesOk.push("CoinGecko Trending");
    for (const c of cgTrend.coins.slice(0, 10)) {
      if (!c.item?.symbol) continue;
      const chg = c.item.data?.price_change_percentage_24h?.usd;
      trendingCoins.push({
        symbol: c.item.symbol.toUpperCase(),
        name: c.item.name ?? c.item.symbol,
        rank: c.item.market_cap_rank ?? null,
        priceChg24hPct: typeof chg === "number" && Number.isFinite(chg) ? Number(chg.toFixed(1)) : null,
      });
    }
  } else sourcesFailed.push("CoinGecko Trending");

  const num = (v?: string) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Number(n.toFixed(3)) : null; };
  const positioning = {
    btcGlobalLsRatio: num(btcGlobal?.[0]?.longShortRatio),
    btcTopTraderLsRatio: num(btcTop?.[0]?.longShortRatio),
    btcTakerBuySellRatio: num(btcTaker?.[0]?.buySellRatio),
    ethGlobalLsRatio: num(ethGlobal?.[0]?.longShortRatio),
    ethTopTraderLsRatio: num(ethTop?.[0]?.longShortRatio),
    mempoolFastFeeSatVb: typeof mempool?.fastestFee === "number" ? mempool.fastestFee : null,
  };
  if (positioning.btcGlobalLsRatio) sourcesOk.push("Binance Futures Crowd");
  else sourcesFailed.push("Binance Futures Crowd");

  const fetchedAt = new Date().toISOString();
  const prevSnap = loadCachedSocialMoodSnapshot(db);
  const seenHeadlines = new Set<string>();
  const topSocialHeadlines: Array<{ source: string; text: string; seenAt?: string }> = [];
  const pushUnique = (source: string, text: string, seenAt?: string) => {
    const clean = text.slice(0, 160).trim();
    const k = clean.toLowerCase().replace(/[^a-z0-9]+/g, " ").slice(0, 56);
    if (!k || seenHeadlines.has(k) || topSocialHeadlines.length >= 40) return;
    seenHeadlines.add(k);
    topSocialHeadlines.push({ source, text: clean, seenAt: seenAt ?? fetchedAt });
  };
  const bySrc = new Map<string, number>();
  for (const p of posts) {
    const cnt = bySrc.get(p.source) ?? 0;
    if (cnt >= 10) continue;
    bySrc.set(p.source, cnt + 1);
    pushUnique(p.source, p.text, fetchedAt);
  }
  for (const old of prevSnap?.topSocialHeadlines ?? []) pushUnique(old.source, old.text, old.seenAt);

  const summary = aggregateSocialMoodAndPositioning(posts, positioning, trendingCoins.length);
  const snapshot: SocialMoodSnapshot = {
    observedAt: fetchedAt, summary, trendingCoins, positioning, topSocialHeadlines, sourcesOk, sourcesFailed,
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
