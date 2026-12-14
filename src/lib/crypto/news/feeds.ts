import crypto from "crypto";
import Database from "better-sqlite3";
import Parser from "rss-parser";
import { withCryptoTransaction } from "../db/client";

const rssParser = new Parser({
  timeout: 6500,
  headers: {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    Accept: "application/rss+xml, application/xml, text/xml, */*",
  },
});

export const CRYPTO_NEWS_SOURCES: Array<{
  name: string;
  url: string;
  tier: "CANONICAL" | "SECONDARY" | "OPTIONAL";
  limit: number;
}> = [
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/", tier: "CANONICAL", limit: 12 },
  { name: "The Block", url: "https://www.theblock.co/rss.xml", tier: "CANONICAL", limit: 12 },
  { name: "Blockworks", url: "https://blockworks.co/feed", tier: "CANONICAL", limit: 12 },
  { name: "DL News", url: "https://www.dlnews.com/arc/outboundfeeds/rss/", tier: "CANONICAL", limit: 12 },
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss", tier: "SECONDARY", limit: 12 },
  { name: "Decrypt", url: "https://decrypt.co/feed", tier: "SECONDARY", limit: 12 },
  { name: "Bitcoin Magazine", url: "https://bitcoinmagazine.com/feed", tier: "SECONDARY", limit: 10 },
  { name: "Journal du Coin FR", url: "https://journalducoin.com/feed/", tier: "SECONDARY", limit: 12 },
  { name: "Cryptoast FR", url: "https://cryptoast.fr/feed/", tier: "SECONDARY", limit: 12 },
  { name: "CryptoPotato", url: "https://cryptopotato.com/feed/", tier: "OPTIONAL", limit: 10 },
  { name: "BeInCrypto", url: "https://beincrypto.com/feed/", tier: "OPTIONAL", limit: 10 },
  {
    name: "Google News FR — Crypto",
    url: "https://news.google.com/rss/search?q=(Bitcoin+OR+Ethereum+OR+Solana+OR+crypto+OR+altcoins+OR+SEC+OR+ETF+Bitcoin)+when:3d&hl=fr&gl=FR&ceid=FR:fr",
    tier: "OPTIONAL",
    limit: 14,
  },
  {
    name: "Google News EN — Crypto & Macro",
    url: "https://news.google.com/rss/search?q=(Bitcoin+OR+Ethereum+OR+Solana+OR+SEC+crypto+OR+Binance+OR+stablecoin+OR+DeFi)+when:2d&hl=en-US&gl=US&ceid=US:en",
    tier: "SECONDARY",
    limit: 14,
  },
];

const KNOWN_SYMBOLS = [
  "BTC", "BITCOIN", "ETH", "ETHEREUM", "SOL", "SOLANA", "XRP", "RIPPLE",
  "BNB", "ADA", "CARDANO", "AVAX", "LINK", "CHAINLINK", "DOGE", "SUI",
  "AAVE", "RENDER", "UNI", "ARB", "OP", "DOT", "NEAR", "TON", "PEPE",
  "ENA", "ETHENA", "TAO", "INJ", "FET", "APT", "ICP", "HBAR", "VET",
  "ALGO", "FIL", "GRT", "LTC", "BCH", "ATOM", "WIF", "BONK", "SHIB",
  "FLOKI", "TRX", "XLM", "ONDO", "PENDLE", "JUP", "SEI", "TIA", "STX",
];

function extractRelatedSymbols(text: string): string {
  const upper = text.toUpperCase();
  const found = new Set<string>();
  const aliases: Record<string, string> = {
    BITCOIN: "BTC", ETHEREUM: "ETH", SOLANA: "SOL", RIPPLE: "XRP",
    CARDANO: "ADA", CHAINLINK: "LINK", ETHENA: "ENA",
  };
  for (const sym of KNOWN_SYMBOLS) {
    if (new RegExp(`\\b${sym}\\b`).test(upper)) found.add(aliases[sym] ?? sym);
  }
  return Array.from(found).join(",");
}

/**
 * Point-in-time safe 14-Source Free Crypto News Aggregator (<= 160 lines):
 * 13 verified zero-key RSS feeds (EN + FR) + GDELT v2 global news API.
 * Stores `published_at` AND `available_at` (ingestion time) so causal backtests never leak future news.
 */
export async function syncCryptoNewsFeeds(
  db: Database.Database
): Promise<{ inserted: number; totalInDb: number; sourcesOk: string[]; sourcesFailed: string[] }> {
  let inserted = 0;
  const sourcesOk: string[] = [];
  const sourcesFailed: string[] = [];
  const now = new Date().toISOString();

  const insertStmt = db.prepare(
    `INSERT OR IGNORE INTO crypto_news_items
     (url, title, source, source_tier, published_at, available_at, fetched_at, summary, related_symbols, classification, payload_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'UNCLASSIFIED', ?)`
  );

  await Promise.all(
    CRYPTO_NEWS_SOURCES.map(async (src) => {
      try {
        const feed = await rssParser.parseURL(src.url);
        const items = (feed.items ?? []).slice(0, src.limit);
        withCryptoTransaction(db, () => {
          for (const item of items) {
            const url = (item.link ?? "").trim();
            const title = (item.title ?? "").trim();
            if (!url || !title) continue;
            const summary = (item.contentSnippet ?? item.content ?? "")
              .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 500).trim();
            const pub = item.isoDate ?? item.pubDate ?? now;
            const related = extractRelatedSymbols(`${title} ${summary}`);
            const hash = crypto.createHash("sha256").update(`${url}|${title}|${pub}|${summary}`).digest("hex");
            const r = insertStmt.run(url, title, src.name, src.tier, pub, now, now, summary, related, hash);
            if (r.changes > 0) inserted++;
          }
        });
        sourcesOk.push(src.name);
      } catch {
        sourcesFailed.push(src.name);
      }
    })
  );

  // 14th source: GDELT v2 Crypto & Digital Assets global stream (strict title filter + canonical ISO date)
  const CRYPTO_TITLE_RE = /(bitcoin|btc|ethereum|eth|solana|sol|crypto|blockchain|defi|binance|coinbase|stablecoin|usdt|usdc|xrp|ripple|doge|etf|web3|altcoin|token|mining|miner|ledger|wallet|sec|fomc|fed)/i;
  const toIsoGdelt = (raw?: string): string => {
    if (!raw) return now;
    const m = raw.match(/^(\d{4})(\d{2})(\d{2})T?(\d{2})(\d{2})(\d{2})Z?$/);
    return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : now;
  };
  try {
    const q = "(%22bitcoin%22%20OR%20%22ethereum%22%20OR%20%22cryptocurrency%22%20OR%20%22solana%22%20OR%20%22stablecoin%22)%20sourcelang:eng";
    const res = await fetch(`https://api.gdeltproject.org/api/v2/doc/doc?query=${q}&mode=ArtList&maxrecords=20&format=json&sort=DateDesc`, {
      signal: AbortSignal.timeout(6500),
    });
    if (res.ok) {
      const json = (await res.json()) as { articles?: Array<{ url?: string; title?: string; domain?: string; seendate?: string }> };
      withCryptoTransaction(db, () => {
        // Purge legacy malformed GDELT rows (non-ISO seendate that sorted above real ISO dates)
        db.prepare(`DELETE FROM crypto_news_items WHERE source LIKE 'GDELT%' AND published_at NOT LIKE '____-__-__%'`).run();
        for (const a of json.articles ?? []) {
          if (!a.url || !a.title || !CRYPTO_TITLE_RE.test(a.title)) continue;
          const pub = toIsoGdelt(a.seendate);
          const summary = `Signal secondaire GDELT Crypto (${a.domain ?? "web"}) — à corroborer.`;
          const related = extractRelatedSymbols(a.title);
          const hash = crypto.createHash("sha256").update(`${a.url}|${a.title}|${pub}`).digest("hex");
          const r = insertStmt.run(a.url, a.title, `GDELT • ${a.domain ?? "web"}`, "SECONDARY", pub, now, now, summary, related, hash);
          if (r.changes > 0) inserted++;
        }
      });
      sourcesOk.push("GDELT Crypto v2");
    } else sourcesFailed.push("GDELT Crypto v2");
  } catch {
    sourcesFailed.push("GDELT Crypto v2");
  }

  const totalInDb = (db.prepare("SELECT COUNT(*) AS c FROM crypto_news_items").get() as { c: number }).c;
  return { inserted, totalInDb, sourcesOk, sourcesFailed };
}
