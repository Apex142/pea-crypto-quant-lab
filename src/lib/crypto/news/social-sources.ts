import Parser from "rss-parser";
import { CrowdPositioningInput, RawSocialPost } from "./social-sentiment-scorer";

export interface EnrichedRawSocialPost extends RawSocialPost {
  url?: string;
  contextTitle?: string;
  publishedAt?: string;
  kind: "reaction" | "post" | "discussion";
}

export interface RawSocialBundle {
  posts: EnrichedRawSocialPost[];
  trendingCoins: Array<{ symbol: string; name: string; rank: number | null; priceChg24hPct: number | null }>;
  positioning: CrowdPositioningInput & { mempoolFastFeeSatVb: number | null };
  sourcesOk: string[];
  sourcesFailed: string[];
}

const rssParser = new Parser({ timeout: 4500, headers: { "User-Agent": "Mozilla/5.0 (compatible; QuantResearch/1.0)" } });

export function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 260);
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

type MastoItem = {
  content?: string; created_at?: string; url?: string;
  favourites_count?: number; reblogs_count?: number; replies_count?: number;
  account?: { acct?: string };
};
type HnComment = { objectID?: string; comment_text?: string; story_title?: string; created_at?: string; points?: number; author?: string };
type HnStory = { objectID?: string; title?: string; url?: string; created_at?: string; points?: number; num_comments?: number; author?: string };
type LemmyResp = { posts?: Array<{ post?: { name?: string; ap_id?: string; published?: string }; counts?: { upvotes?: number; comments?: number }; creator?: { name?: string } }> };

/**
 * 100% Free, Zero-Account Multi-Platform Social & News-Reaction Collector (<= 200 lines):
 * - Hacker News live COMMENTS (real human reactions directly tied to news headlines) + Stories
 * - Mastodon public streams (#bitcoin, #crypto, #ethereum, #solana) with likes/boosts/replies
 * - Reddit Crypto crowd (r/CryptoCurrency, r/Bitcoin, r/ethereum, r/solana) via Google News RSS
 * - Lemmy.world Crypto & Bitcoin communities (upvotes & comment counts)
 * - CoinGecko Trending + Binance Futures Crowd L/S & Top-Trader + Mempool.space
 */
export async function fetchAllFreeSocialSources(): Promise<RawSocialBundle> {
  const nowMs = Date.now();
  const posts: EnrichedRawSocialPost[] = [];
  const sourcesOk: string[] = [];
  const sourcesFailed: string[] = [];
  const trendingCoins: RawSocialBundle["trendingCoins"] = [];

  const weekAgoSec = Math.floor((nowMs - 7 * 86_400_000) / 1000);
  const [
    mastoBtc, mastoCrypto, mastoEth, mastoSol, hnComments, hnStories,
    redditFeed, lemmyCrypto, lemmyBtc, cgTrend,
    btcGlobal, btcTop, btcTaker, ethGlobal, ethTop, mempool,
  ] = await Promise.all([
    fetchJsonSafe<MastoItem[]>("https://mastodon.social/api/v1/timelines/tag/bitcoin?limit=15"),
    fetchJsonSafe<MastoItem[]>("https://mastodon.social/api/v1/timelines/tag/crypto?limit=15"),
    fetchJsonSafe<MastoItem[]>("https://mastodon.social/api/v1/timelines/tag/ethereum?limit=10"),
    fetchJsonSafe<MastoItem[]>("https://mastodon.social/api/v1/timelines/tag/solana?limit=10"),
    fetchJsonSafe<{ hits?: HnComment[] }>(`https://hn.algolia.com/api/v1/search_by_date?query=bitcoin+OR+crypto+OR+ethereum+OR+solana&tags=comment&numericFilters=created_at_i>${weekAgoSec}&hitsPerPage=18`),
    fetchJsonSafe<{ hits?: HnStory[] }>(`https://hn.algolia.com/api/v1/search_by_date?query=bitcoin+OR+ethereum+OR+solana+OR+crypto&tags=story&numericFilters=created_at_i>${weekAgoSec}&hitsPerPage=12`),
    rssParser.parseURL("https://news.google.com/rss/search?q=site:reddit.com/r/CryptoCurrency+OR+site:reddit.com/r/Bitcoin+OR+site:reddit.com/r/ethereum+OR+site:reddit.com/r/solana+when:2d&hl=en-US&gl=US&ceid=US:en").catch(() => null),
    fetchJsonSafe<LemmyResp>("https://lemmy.world/api/v3/post/list?community_name=cryptocurrency&sort=New&limit=12"),
    fetchJsonSafe<LemmyResp>("https://lemmy.world/api/v3/post/list?community_name=bitcoin&sort=New&limit=10"),
    fetchJsonSafe<{ coins?: Array<{ item?: { symbol?: string; name?: string; market_cap_rank?: number; data?: { price_change_percentage_24h?: { usd?: number } } } }> }>("https://api.coingecko.com/api/v3/search/trending"),
    fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=BTCUSDT&period=15m&limit=1"),
    fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=BTCUSDT&period=15m&limit=1"),
    fetchJsonSafe<Array<{ buySellRatio?: string }>>("https://fapi.binance.com/futures/data/takerlongshortRatio?symbol=BTCUSDT&period=15m&limit=1"),
    fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=ETHUSDT&period=15m&limit=1"),
    fetchJsonSafe<Array<{ longShortRatio?: string }>>("https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=ETHUSDT&period=15m&limit=1"),
    fetchJsonSafe<{ fastestFee?: number }>("https://mempool.space/api/v1/fees/recommended"),
  ]);

  const ageFrom = (iso?: string, fallbackH = 4) => {
    const ts = iso ? Date.parse(iso) : NaN;
    return Number.isFinite(ts) ? Math.max(0, (nowMs - ts) / 3_600_000) : fallbackH;
  };

  if (hnComments?.hits?.length) {
    sourcesOk.push("HN Réactions");
    for (const c of hnComments.hits) {
      const text = stripHtml(c.comment_text ?? "");
      if (text.length < 20) continue;
      posts.push({
        source: "HN Réaction", kind: "reaction", text,
        contextTitle: c.story_title ? stripHtml(c.story_title).slice(0, 110) : undefined,
        url: c.objectID ? `https://news.ycombinator.com/item?id=${c.objectID}` : undefined,
        publishedAt: c.created_at, ageHours: ageFrom(c.created_at, 6), engagement: (c.points ?? 2) + 3, author: c.author,
      });
    }
  } else sourcesFailed.push("HN Réactions");

  const addMasto = (arr: MastoItem[] | null, label: string) => {
    if (Array.isArray(arr) && arr.length > 0) {
      sourcesOk.push(label);
      for (const m of arr) {
        const text = stripHtml(m.content ?? "");
        if (!text) continue;
        const eng = (m.favourites_count ?? 0) + (m.reblogs_count ?? 0) * 2 + (m.replies_count ?? 0) * 3;
        posts.push({ source: "Mastodon", kind: "post", text, url: m.url, publishedAt: m.created_at, ageHours: ageFrom(m.created_at, 2), engagement: eng, author: m.account?.acct });
      }
    } else sourcesFailed.push(label);
  };
  addMasto(mastoBtc, "Mastodon #btc"); addMasto(mastoCrypto, "Mastodon #crypto");
  addMasto(mastoEth, "Mastodon #eth"); addMasto(mastoSol, "Mastodon #sol");

  if (redditFeed?.items?.length) {
    sourcesOk.push("Reddit Crowd");
    for (const r of redditFeed.items.slice(0, 20)) {
      if (!r.title) continue;
      posts.push({ source: "Reddit", kind: "discussion", text: stripHtml(r.title), url: r.link, publishedAt: r.isoDate ?? r.pubDate, ageHours: ageFrom(r.isoDate, 10), engagement: 6 });
    }
  } else sourcesFailed.push("Reddit Crowd");

  const addLemmy = (resp: LemmyResp | null, label: string) => {
    if (resp?.posts?.length) {
      sourcesOk.push(label);
      for (const item of resp.posts) {
        const title = item.post?.name;
        if (!title) continue;
        const eng = (item.counts?.upvotes ?? 1) + (item.counts?.comments ?? 0) * 2;
        posts.push({ source: "Lemmy", kind: "discussion", text: stripHtml(title), url: item.post?.ap_id, publishedAt: item.post?.published, ageHours: ageFrom(item.post?.published, 12), engagement: eng, author: item.creator?.name });
      }
    } else sourcesFailed.push(label);
  };
  addLemmy(lemmyCrypto, "Lemmy Crypto"); addLemmy(lemmyBtc, "Lemmy BTC");

  if (hnStories?.hits?.length) {
    sourcesOk.push("HackerNews");
    for (const h of hnStories.hits) {
      if (!h.title) continue;
      posts.push({
        source: "HackerNews", kind: "discussion", text: h.title.slice(0, 220),
        url: h.url || (h.objectID ? `https://news.ycombinator.com/item?id=${h.objectID}` : undefined),
        publishedAt: h.created_at, ageHours: ageFrom(h.created_at, 12), engagement: (h.points ?? 1) + (h.num_comments ?? 0), author: h.author,
      });
    }
  } else sourcesFailed.push("HackerNews");

  if (cgTrend?.coins?.length) {
    sourcesOk.push("CoinGecko Trending");
    for (const c of cgTrend.coins.slice(0, 10)) {
      if (!c.item?.symbol) continue;
      const chg = c.item.data?.price_change_percentage_24h?.usd;
      trendingCoins.push({
        symbol: c.item.symbol.toUpperCase(), name: c.item.name ?? c.item.symbol,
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

  return { posts, trendingCoins, positioning, sourcesOk, sourcesFailed };
}
