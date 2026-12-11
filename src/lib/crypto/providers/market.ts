import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";

export interface CryptoBar {
  openTime: string; // ISO YYYY-MM-DD (for 1d) or ISO timestamp
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
}

export interface CatalogCryptoItem {
  assetKey: string;
  symbol: string;
  name: string;
  coingeckoId: string | null;
  binanceSymbol: string | null;
  yahooSymbol: string | null;
  marketCapRank: number | null;
  lastPriceUsd: number | null;
  priceChange24hPct: number | null;
  volume24hUsd: number | null;
  marketCapUsd: number | null;
}

const CACHE_DIR =
  process.env.VERCEL === "1" || process.env.AWS_LAMBDA_FUNCTION_NAME
    ? path.join(os.tmpdir(), "crypto-cache")
    : path.join(process.cwd(), "data", "cache");
const COINGECKO_LIST_CACHE = path.join(CACHE_DIR, "coingecko-catalog.json");
const BINANCE_PAIRS_CACHE = path.join(CACHE_DIR, "binance-spot-pairs.json");
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function ensureCacheDir(): void {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }
}

function sha256(str: string): string {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function recordQuality(
  db: Database.Database,
  source: string,
  status: "OK" | "DEGRADED" | "ERROR",
  recordsCount: number,
  error?: string
): void {
  const now = new Date().toISOString();
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO crypto_data_quality (source, status, last_success_at, last_error, records_count, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(source) DO UPDATE SET
         status = excluded.status,
         last_success_at = COALESCE(excluded.last_success_at, crypto_data_quality.last_success_at),
         last_error = excluded.last_error,
         records_count = excluded.records_count,
         updated_at = excluded.updated_at`
    ).run(source, status, status === "OK" ? now : null, error ?? null, recordsCount, now);
  });
}

/**
 * Loads Binance public Spot USDT pairs (data-api.binance.vision — official public market endpoint).
 * Cached 24h on disk.
 */
export async function loadBinanceSpotPairs(): Promise<Map<string, string>> {
  ensureCacheDir();
  try {
    if (fs.existsSync(BINANCE_PAIRS_CACHE)) {
      const stat = fs.statSync(BINANCE_PAIRS_CACHE);
      if (Date.now() - stat.mtimeMs < CACHE_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(BINANCE_PAIRS_CACHE, "utf8")) as Array<[string, string]>;
        return new Map(parsed);
      }
    }
  } catch {
    // rebuild cache
  }

  const map = new Map<string, string>();
  try {
    const res = await fetch("https://data-api.binance.vision/api/v3/exchangeInfo?permissions=SPOT", {
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        symbols?: Array<{ symbol: string; baseAsset: string; quoteAsset: string; status: string }>;
      };
      for (const s of json.symbols ?? []) {
        if (s.status === "TRADING" && s.quoteAsset === "USDT") {
          map.set(s.baseAsset.toUpperCase(), s.symbol);
        }
      }
      fs.writeFileSync(BINANCE_PAIRS_CACHE, JSON.stringify(Array.from(map.entries())), "utf8");
    }
  } catch {
    // fallback to existing cache if available
  }
  return map;
}

/**
 * Loads full CoinGecko active catalog (/coins/list — thousands of cryptos in 1 call, cached 24h).
 */
export async function loadCoinGeckoCatalog(): Promise<Array<{ id: string; symbol: string; name: string }>> {
  ensureCacheDir();
  try {
    if (fs.existsSync(COINGECKO_LIST_CACHE)) {
      const stat = fs.statSync(COINGECKO_LIST_CACHE);
      if (Date.now() - stat.mtimeMs < CACHE_TTL_MS) {
        return JSON.parse(fs.readFileSync(COINGECKO_LIST_CACHE, "utf8")) as Array<{
          id: string;
          symbol: string;
          name: string;
        }>;
      }
    }
  } catch {
    // rebuild
  }

  try {
    const res = await fetch("https://api.coingecko.com/api/v3/coins/list?include_platform=false", {
      headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      const list = (await res.json()) as Array<{ id: string; symbol: string; name: string }>;
      if (Array.isArray(list) && list.length > 0) {
        fs.writeFileSync(COINGECKO_LIST_CACHE, JSON.stringify(list), "utf8");
        return list;
      }
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * Searches ANY crypto across:
 * 1) Live CoinGecko /search (ranked by market cap, covers 14,000+ coins)
 * 2) Local cached CoinGecko catalog + Binance Spot USDT pairs
 * 3) Direct Binance Spot fallback (e.g. "PEPE", "WIF", "TAO", "FET", etc.)
 */
export async function searchAllCryptos(
  db: Database.Database,
  query: string,
  limit = 30
): Promise<{ results: CatalogCryptoItem[]; catalogSize: number; binancePairsCount: number }> {
  const q = query.trim().toLowerCase();
  const [binancePairs, cgCatalog] = await Promise.all([loadBinanceSpotPairs(), loadCoinGeckoCatalog()]);

  // Empty query => return top market cap cryptos from CoinGecko /coins/markets + local DB
  if (!q) {
    try {
      const res = await fetch(
        "https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1&sparkline=false&price_change_percentage=24h",
        {
          headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
          signal: AbortSignal.timeout(12000),
        }
      );
      if (res.ok) {
        const rows = (await res.json()) as Array<{
          id: string;
          symbol: string;
          name: string;
          market_cap_rank: number | null;
          current_price: number | null;
          price_change_percentage_24h: number | null;
          total_volume: number | null;
          market_cap: number | null;
        }>;
        const results: CatalogCryptoItem[] = rows.slice(0, limit).map((r) => {
          const sym = r.symbol.toUpperCase();
          return {
            assetKey: `coingecko:${r.id}:native:-`,
            symbol: sym,
            name: r.name,
            coingeckoId: r.id,
            binanceSymbol: binancePairs.get(sym) ?? null,
            yahooSymbol: `${sym}-USD`,
            marketCapRank: r.market_cap_rank,
            lastPriceUsd: r.current_price,
            priceChange24hPct: r.price_change_percentage_24h,
            volume24hUsd: r.total_volume,
            marketCapUsd: r.market_cap,
          };
        });
        recordQuality(db, "COINGECKO_MARKETS", "OK", results.length);
        return { results, catalogSize: cgCatalog.length, binancePairsCount: binancePairs.size };
      }
    } catch {
      // fall through to DB
    }

    const dbRows = db
      .prepare("SELECT * FROM crypto_assets ORDER BY COALESCE(market_cap_rank, 999999) ASC LIMIT ?")
      .all(limit) as Array<Record<string, unknown>>;
    return {
      results: dbRows.map((r) => ({
        assetKey: String(r.asset_key),
        symbol: String(r.symbol),
        name: String(r.name),
        coingeckoId: r.coingecko_id ? String(r.coingecko_id) : null,
        binanceSymbol: r.binance_symbol ? String(r.binance_symbol) : null,
        yahooSymbol: r.yahoo_symbol ? String(r.yahoo_symbol) : null,
        marketCapRank: typeof r.market_cap_rank === "number" ? r.market_cap_rank : null,
        lastPriceUsd: typeof r.last_price_usd === "number" ? r.last_price_usd : null,
        priceChange24hPct: typeof r.price_change_24h_pct === "number" ? r.price_change_24h_pct : null,
        volume24hUsd: typeof r.volume_24h_usd === "number" ? r.volume_24h_usd : null,
        marketCapUsd: typeof r.market_cap_usd === "number" ? r.market_cap_usd : null,
      })),
      catalogSize: cgCatalog.length,
      binancePairsCount: binancePairs.size,
    };
  }

  const out: CatalogCryptoItem[] = [];
  const seen = new Set<string>();

  // 1) CoinGecko live search (best ranked relevance across all ~14,000+ coins)
  try {
    const res = await fetch(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(q)}`, {
      headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        coins?: Array<{ id: string; symbol: string; name: string; market_cap_rank: number | null }>;
      };
      for (const c of (json.coins ?? []).slice(0, limit)) {
        const sym = c.symbol.toUpperCase();
        const key = `coingecko:${c.id}:native:-`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          assetKey: key,
          symbol: sym,
          name: c.name,
          coingeckoId: c.id,
          binanceSymbol: binancePairs.get(sym) ?? null,
          yahooSymbol: `${sym}-USD`,
          marketCapRank: c.market_cap_rank,
          lastPriceUsd: null,
          priceChange24hPct: null,
          volume24hUsd: null,
          marketCapUsd: null,
        });
      }
    }
  } catch {
    // fallback to local catalog
  }

  // 2) Local CoinGecko catalog fallback if search yielded few results
  if (out.length < limit && cgCatalog.length > 0) {
    const exactMatches = cgCatalog.filter(
      (c) => c.symbol.toLowerCase() === q || c.id.toLowerCase() === q
    );
    const partialMatches = cgCatalog.filter(
      (c) =>
        c.symbol.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        c.id.toLowerCase().includes(q)
    );
    for (const c of [...exactMatches, ...partialMatches]) {
      if (out.length >= limit) break;
      const key = `coingecko:${c.id}:native:-`;
      if (seen.has(key)) continue;
      seen.add(key);
      const sym = c.symbol.toUpperCase();
      out.push({
        assetKey: key,
        symbol: sym,
        name: c.name,
        coingeckoId: c.id,
        binanceSymbol: binancePairs.get(sym) ?? null,
        yahooSymbol: `${sym}-USD`,
        marketCapRank: null,
        lastPriceUsd: null,
        priceChange24hPct: null,
        volume24hUsd: null,
        marketCapUsd: null,
      });
    }
  }

  // 3) Direct Binance Spot match (for ultra-recent listings)
  const qUpper = q.toUpperCase().replace(/USDT$/, "");
  for (const [base, pair] of binancePairs.entries()) {
    if (out.length >= limit) break;
    if (base === qUpper || base.includes(qUpper)) {
      const alreadyHasSym = out.some((x) => x.symbol === base);
      if (alreadyHasSym) continue;
      const key = `binance:${pair}:native:-`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        assetKey: key,
        symbol: base,
        name: `${base} (Binance Spot)`,
        coingeckoId: null,
        binanceSymbol: pair,
        yahooSymbol: `${base}-USD`,
        marketCapRank: null,
        lastPriceUsd: null,
        priceChange24hPct: null,
        volume24hUsd: null,
        marketCapUsd: null,
      });
    }
  }

  return { results: out.slice(0, limit), catalogSize: cgCatalog.length, binancePairsCount: binancePairs.size };
}

export function upsertCryptoAssetAndWatchlist(
  db: Database.Database,
  item: CatalogCryptoItem,
  addToWatchlist = true
): void {
  const now = new Date().toISOString();
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO crypto_assets
       (asset_key, symbol, name, chain, contract, coingecko_id, binance_symbol, yahoo_symbol,
        market_cap_rank, last_price_usd, price_change_24h_pct, volume_24h_usd, market_cap_usd, updated_at)
       VALUES (?, ?, ?, 'native', '-', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(asset_key) DO UPDATE SET
         symbol = excluded.symbol,
         name = excluded.name,
         coingecko_id = COALESCE(excluded.coingecko_id, crypto_assets.coingecko_id),
         binance_symbol = COALESCE(excluded.binance_symbol, crypto_assets.binance_symbol),
         yahoo_symbol = COALESCE(excluded.yahoo_symbol, crypto_assets.yahoo_symbol),
         market_cap_rank = COALESCE(excluded.market_cap_rank, crypto_assets.market_cap_rank),
         last_price_usd = COALESCE(excluded.last_price_usd, crypto_assets.last_price_usd),
         price_change_24h_pct = COALESCE(excluded.price_change_24h_pct, crypto_assets.price_change_24h_pct),
         volume_24h_usd = COALESCE(excluded.volume_24h_usd, crypto_assets.volume_24h_usd),
         market_cap_usd = COALESCE(excluded.market_cap_usd, crypto_assets.market_cap_usd),
         updated_at = excluded.updated_at`
    ).run(
      item.assetKey,
      item.symbol.toUpperCase(),
      item.name,
      item.coingeckoId,
      item.binanceSymbol,
      item.yahooSymbol ?? `${item.symbol.toUpperCase()}-USD`,
      item.marketCapRank,
      item.lastPriceUsd,
      item.priceChange24hPct,
      item.volume24hUsd,
      item.marketCapUsd,
      now
    );

    if (addToWatchlist) {
      db.prepare(
        `INSERT OR IGNORE INTO crypto_watchlist (asset_key, sort_rank, notes, added_at)
         VALUES (?, ?, 'Ajouté via recherche universelle', ?)`
      ).run(item.assetKey, item.marketCapRank ?? 999, now);
    }
  });
}

/**
 * Fetches daily OHLCV bars for ANY crypto using cascading 100%-free providers:
 * 1) Binance Spot Public Klines (data-api.binance.vision, up to 1000 daily bars!)
 * 2) Yahoo Finance v8 public chart (<SYMBOL>-USD, 2y+)
 * 3) CoinGecko /coins/{id}/market_chart (up to 365 daily bars)
 */
export async function fetchCryptoDailyBars(params: {
  binanceSymbol?: string | null;
  yahooSymbol?: string | null;
  coingeckoId?: string | null;
  limit?: number;
}): Promise<CryptoBar[]> {
  const limit = Math.min(1000, params.limit ?? 730);

  // 1) Binance Spot Public Klines
  if (params.binanceSymbol) {
    try {
      const url = `https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(
        params.binanceSymbol
      )}&interval=1d&limit=${limit}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
      if (res.ok) {
        const raw = (await res.json()) as Array<Array<string | number>>;
        if (Array.isArray(raw) && raw.length > 0) {
          return raw
            .map((k) => ({
              openTime: new Date(Number(k[0])).toISOString().slice(0, 10),
              open: Number(k[1]),
              high: Number(k[2]),
              low: Number(k[3]),
              close: Number(k[4]),
              volume: Number(k[5]),
              source: "binance_spot_public",
            }))
            .filter((b) => Number.isFinite(b.close) && b.close > 0);
        }
      }
    } catch {
      // fallback next
    }
  }

  // 2) Yahoo Finance public v8 chart
  if (params.yahooSymbol) {
    try {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
        params.yahooSymbol
      )}?interval=1d&range=3y&events=history`;
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" },
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          chart?: {
            result?: Array<{
              timestamp?: number[];
              indicators?: {
                quote?: Array<{
                  open?: Array<number | null>;
                  high?: Array<number | null>;
                  low?: Array<number | null>;
                  close?: Array<number | null>;
                  volume?: Array<number | null>;
                }>;
              };
            }>;
          };
        };
        const r = json.chart?.result?.[0];
        const ts = r?.timestamp ?? [];
        const q = r?.indicators?.quote?.[0];
        if (ts.length > 0 && q) {
          const bars: CryptoBar[] = [];
          for (let i = 0; i < ts.length; i++) {
            const close = q.close?.[i];
            if (close == null || !Number.isFinite(close) || close <= 0) continue;
            bars.push({
              openTime: new Date(ts[i] * 1000).toISOString().slice(0, 10),
              open: q.open?.[i] ?? close,
              high: q.high?.[i] ?? close,
              low: q.low?.[i] ?? close,
              close,
              volume: q.volume?.[i] ?? 0,
              source: "yahoo_public_uncontracted",
            });
          }
          if (bars.length > 0) return bars;
        }
      }
    } catch {
      // fallback next
    }
  }

  // 3) CoinGecko market_chart (365d free)
  if (params.coingeckoId) {
    try {
      const url = `https://api.coingecko.com/api/v3/coins/${encodeURIComponent(
        params.coingeckoId
      )}/market_chart?vs_currency=usd&days=365&interval=daily`;
      const res = await fetch(url, {
        headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(12000),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          prices?: Array<[number, number]>;
          total_volumes?: Array<[number, number]>;
        };
        const prices = json.prices ?? [];
        const vols = new Map((json.total_volumes ?? []).map(([t, v]) => [new Date(t).toISOString().slice(0, 10), v]));
        const byDate = new Map<string, CryptoBar>();
        for (const [t, p] of prices) {
          if (!Number.isFinite(p) || p <= 0) continue;
          const d = new Date(t).toISOString().slice(0, 10);
          byDate.set(d, {
            openTime: d,
            open: p,
            high: p,
            low: p,
            close: p,
            volume: vols.get(d) ?? 0,
            source: "coingecko_public",
          });
        }
        return Array.from(byDate.values()).sort((a, b) => a.openTime.localeCompare(b.openTime));
      }
    } catch {
      // return empty
    }
  }

  return [];
}

export function upsertCryptoBars(
  db: Database.Database,
  assetKey: string,
  interval: "1d" | "4h" | "1h",
  bars: CryptoBar[]
): number {
  if (!bars.length) return 0;
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO crypto_bars (asset_key, interval, open_time, open, high, low, close, volume, source, fetched_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(asset_key, interval, open_time) DO UPDATE SET
       open = excluded.open,
       high = excluded.high,
       low = excluded.low,
       close = excluded.close,
       volume = excluded.volume,
       source = excluded.source,
       fetched_at = excluded.fetched_at`
  );
  const lastBar = bars[bars.length - 1];
  const prevBar = bars.length >= 2 ? bars[bars.length - 2] : null;
  const chg24 = prevBar && prevBar.close > 0 ? ((lastBar.close - prevBar.close) / prevBar.close) * 100 : null;

  withCryptoTransaction(db, () => {
    for (const b of bars) {
      stmt.run(assetKey, interval, b.openTime, b.open, b.high, b.low, b.close, b.volume, b.source, now);
    }
    db.prepare(
      `UPDATE crypto_assets
       SET last_price_usd = ?,
           price_change_24h_pct = COALESCE(?, price_change_24h_pct),
           volume_24h_usd = CASE WHEN ? > 0 THEN ? * ? ELSE volume_24h_usd END,
           updated_at = ?
       WHERE asset_key = ?`
    ).run(lastBar.close, chg24, lastBar.volume, lastBar.volume, lastBar.close, now, assetKey);
  });
  return bars.length;
}

export function getCryptoBars(
  db: Database.Database,
  assetKey: string,
  interval: "1d" | "4h" | "1h" = "1d",
  limit = 730
): CryptoBar[] {
  const rows = db
    .prepare(
      `SELECT open_time AS openTime, open, high, low, close, volume, source
       FROM crypto_bars
       WHERE asset_key = ? AND interval = ?
       ORDER BY open_time DESC
       LIMIT ?`
    )
    .all(assetKey, interval, limit) as CryptoBar[];
  return rows.reverse();
}

/**
 * Fetches Binance Futures Perpetual Funding Rate + Open Interest (100% free public endpoints).
 */
export async function syncCryptoDerivatives(
  db: Database.Database,
  assetKey: string,
  binanceSymbol: string | null
): Promise<{ ok: boolean; fundingRate: number | null; openInterestUsd: number | null }> {
  if (!binanceSymbol) return { ok: false, fundingRate: null, openInterestUsd: null };
  const now = new Date().toISOString();
  try {
    const [premRes, oiRes] = await Promise.all([
      fetch(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(binanceSymbol)}`, {
        signal: AbortSignal.timeout(10000),
      }),
      fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${encodeURIComponent(binanceSymbol)}`, {
        signal: AbortSignal.timeout(10000),
      }),
    ]);

    if (!premRes.ok) return { ok: false, fundingRate: null, openInterestUsd: null };
    const prem = (await premRes.json()) as { lastFundingRate?: string; markPrice?: string; time?: number };
    const fundingRate = prem.lastFundingRate ? Number(prem.lastFundingRate) : null;
    const markPrice = prem.markPrice ? Number(prem.markPrice) : null;

    let openInterestUsd: number | null = null;
    if (oiRes.ok) {
      const oi = (await oiRes.json()) as { openInterest?: string };
      if (oi.openInterest && markPrice) {
        openInterestUsd = Number(oi.openInterest) * markPrice;
      }
    }

    const observedAt = prem.time ? new Date(prem.time).toISOString() : now;
    const hash = sha256(JSON.stringify({ binanceSymbol, fundingRate, markPrice, openInterestUsd, observedAt }));
    withCryptoTransaction(db, () => {
      db.prepare(
        `INSERT OR IGNORE INTO crypto_derivatives
         (asset_key, binance_symbol, funding_rate, mark_price, open_interest_usd, observed_at, available_at, fetched_at, source, payload_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'binance_futures_public', ?)`
      ).run(assetKey, binanceSymbol, fundingRate, markPrice, openInterestUsd, observedAt, now, now, hash);
    });
    recordQuality(db, "BINANCE_FUTURES", "OK", 1);
    return { ok: true, fundingRate, openInterestUsd };
  } catch (err) {
    recordQuality(db, "BINANCE_FUTURES", "DEGRADED", 0, err instanceof Error ? err.message : String(err));
    return { ok: false, fundingRate: null, openInterestUsd: null };
  }
}

/**
 * Syncs free Crypto Macro & On-Chain snapshots:
 * - Alternative.me Crypto Fear & Greed (with attribution)
 * - CoinGecko Global (BTC Dominance, ETH Dominance, Total Market Cap)
 * - DeFiLlama Total DeFi TVL (free public endpoint)
 * - Yahoo ^GSPC (S&P 500 daily series for cross-asset Beta/Correlation)
 */
export async function syncCryptoMacroAndOnChain(
  db: Database.Database
): Promise<{ synced: string[]; failed: string[] }> {
  const synced: string[] = [];
  const failed: string[] = [];
  const now = new Date().toISOString();
  const today = now.slice(0, 10);

  const upsertMacro = (seriesId: string, observedAt: string, value: number, unit: string, source: string) => {
    const hash = sha256(`${seriesId}|${observedAt}|${value}|${source}`);
    withCryptoTransaction(db, () => {
      db.prepare(
        `INSERT OR REPLACE INTO crypto_macro_snapshots
         (series_id, observed_at, available_at, value, unit, source, fetched_at, payload_sha256)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(seriesId, observedAt, now, value, unit, source, now, hash);
    });
  };

  // 1) Alternative.me Fear & Greed
  try {
    const res = await fetch("https://api.alternative.me/fng/?limit=1", { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as { data?: Array<{ value?: string }> };
    const val = Number(json.data?.[0]?.value);
    if (Number.isFinite(val)) {
      upsertMacro("CRYPTO_FEAR_GREED", today, val, "/100", "Alternative.me (attribution requise)");
      synced.push("CRYPTO_FEAR_GREED");
      recordQuality(db, "ALTERNATIVE_ME_FNG", "OK", 1);
    }
  } catch (err) {
    failed.push("CRYPTO_FEAR_GREED");
    recordQuality(db, "ALTERNATIVE_ME_FNG", "DEGRADED", 0, err instanceof Error ? err.message : String(err));
  }

  // 2) CoinGecko Global (BTC Dominance, Total Market Cap)
  try {
    const res = await fetch("https://api.coingecko.com/api/v3/global", {
      headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      data?: {
        market_cap_percentage?: { btc?: number; eth?: number };
        total_market_cap?: { usd?: number };
        market_cap_change_percentage_24h_usd?: number;
      };
    };
    const btcDom = json.data?.market_cap_percentage?.btc;
    const ethDom = json.data?.market_cap_percentage?.eth;
    const totalMcap = json.data?.total_market_cap?.usd;
    if (typeof btcDom === "number" && Number.isFinite(btcDom)) {
      upsertMacro("BTC_DOMINANCE_PCT", today, Number(btcDom.toFixed(2)), "%", "CoinGecko Global");
      synced.push("BTC_DOMINANCE_PCT");
    }
    if (typeof ethDom === "number" && Number.isFinite(ethDom)) {
      upsertMacro("ETH_DOMINANCE_PCT", today, Number(ethDom.toFixed(2)), "%", "CoinGecko Global");
      synced.push("ETH_DOMINANCE_PCT");
    }
    if (typeof totalMcap === "number" && Number.isFinite(totalMcap)) {
      upsertMacro("CRYPTO_TOTAL_MCAP_USD_B", today, Number((totalMcap / 1e9).toFixed(2)), "Md$", "CoinGecko Global");
      synced.push("CRYPTO_TOTAL_MCAP_USD_B");
    }
    recordQuality(db, "COINGECKO_GLOBAL", "OK", 3);
  } catch (err) {
    failed.push("COINGECKO_GLOBAL");
    recordQuality(db, "COINGECKO_GLOBAL", "DEGRADED", 0, err instanceof Error ? err.message : String(err));
  }

  // 3) DeFiLlama Total TVL (free public endpoint)
  try {
    const res = await fetch("https://api.llama.fi/v2/historicalChainTvl", {
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows = (await res.json()) as Array<{ date: number; tvl: number }>;
    const last = rows[rows.length - 1];
    if (last && Number.isFinite(last.tvl)) {
      const obsDate = new Date(last.date * 1000).toISOString().slice(0, 10);
      upsertMacro("DEFI_TOTAL_TVL_USD_B", obsDate, Number((last.tvl / 1e9).toFixed(2)), "Md$", "DeFiLlama Public");
      synced.push("DEFI_TOTAL_TVL_USD_B");
      recordQuality(db, "DEFILLAMA_TVL", "OK", 1);
    }
  } catch (err) {
    failed.push("DEFI_TOTAL_TVL_USD_B");
    recordQuality(db, "DEFILLAMA_TVL", "DEGRADED", 0, err instanceof Error ? err.message : String(err));
  }

  // 4) S&P 500 (^GSPC) stored in crypto_assets/crypto_bars as benchmark for Beta/Corrélation
  try {
    const spBars = await fetchCryptoDailyBars({ yahooSymbol: "^GSPC", limit: 400 });
    if (spBars.length > 0) {
      upsertCryptoAssetAndWatchlist(
        db,
        {
          assetKey: "benchmark:sp500:index:-",
          symbol: "SP500",
          name: "S&P 500 Benchmark (Corrélation)",
          coingeckoId: null,
          binanceSymbol: null,
          yahooSymbol: "^GSPC",
          marketCapRank: null,
          lastPriceUsd: spBars[spBars.length - 1].close,
          priceChange24hPct: null,
          volume24hUsd: null,
          marketCapUsd: null,
        },
        false
      );
      upsertCryptoBars(db, "benchmark:sp500:index:-", "1d", spBars);
      synced.push("SP500_BENCHMARK");
      recordQuality(db, "YAHOO_SP500", "OK", spBars.length);
    }
  } catch (err) {
    failed.push("SP500_BENCHMARK");
    recordQuality(db, "YAHOO_SP500", "DEGRADED", 0, err instanceof Error ? err.message : String(err));
  }

  return { synced, failed };
}

/**
 * Syncs OHLCV + Derivatives for the watchlist (controlled concurrency to respect rate limits).
 */
export async function syncWatchlistMarketData(
  db: Database.Database,
  focusAssetKey?: string
): Promise<{ syncedAssets: string[]; failedAssets: string[]; totalBars: number }> {
  const rows = db
    .prepare(
      `SELECT a.asset_key, a.symbol, a.coingecko_id, a.binance_symbol, a.yahoo_symbol
       FROM crypto_watchlist w
       JOIN crypto_assets a ON a.asset_key = w.asset_key
       ORDER BY w.sort_rank ASC`
    )
    .all() as Array<{
    asset_key: string;
    symbol: string;
    coingecko_id: string | null;
    binance_symbol: string | null;
    yahoo_symbol: string | null;
  }>;

  if (focusAssetKey && !rows.some((r) => r.asset_key === focusAssetKey)) {
    const extra = db
      .prepare("SELECT asset_key, symbol, coingecko_id, binance_symbol, yahoo_symbol FROM crypto_assets WHERE asset_key = ?")
      .get(focusAssetKey) as (typeof rows)[number] | undefined;
    if (extra) rows.unshift(extra);
  }

  const syncedAssets: string[] = [];
  const failedAssets: string[] = [];
  let totalBars = 0;

  const batchSize = 5;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (a) => {
        try {
          const bars = await fetchCryptoDailyBars({
            binanceSymbol: a.binance_symbol,
            yahooSymbol: a.yahoo_symbol,
            coingeckoId: a.coingecko_id,
            limit: 730,
          });
          if (bars.length > 0) {
            totalBars += upsertCryptoBars(db, a.asset_key, "1d", bars);
            syncedAssets.push(a.symbol);
          } else {
            failedAssets.push(a.symbol);
          }
          await syncCryptoDerivatives(db, a.asset_key, a.binance_symbol);
        } catch {
          failedAssets.push(a.symbol);
        }
      })
    );
  }

  recordQuality(
    db,
    "BINANCE_SPOT_OHLCV",
    syncedAssets.length > 0 ? "OK" : "DEGRADED",
    totalBars,
    failedAssets.length > 0 ? `Échecs: ${failedAssets.join(", ")}` : undefined
  );

  return { syncedAssets, failedAssets, totalBars };
}
