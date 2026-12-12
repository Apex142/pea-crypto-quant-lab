import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import type { LiveTickerQuote } from "./binance-scanner";

const EXCLUDED_BASE_ASSETS = new Set([
  "USDC", "FDUSD", "TUSD", "USDP", "BUSD", "DAI", "USDE", "USD1", "RLUSD", "XUSD", "BFUSD",
  "PYUSD", "USDS", "USTC", "EUR", "AEUR", "EURI", "GBP", "TRY", "BRL", "ARS", "PLN", "RON",
  "WBTC", "WETH", "WBETH", "STETH", "BNSOL", "PAXG", "XAUT",
]);

const LEVERAGED_SUFFIX = /(UP|DOWN|BULL|BEAR|[235][LS])$/;

export const DYNAMIC_UNIVERSE_MIN_VOL_USD = 8_000_000;
export const DYNAMIC_UNIVERSE_MIN_TRADES_24H = 5_000;
export const DYNAMIC_UNIVERSE_MAX_ASSETS = 140;

interface RawBinance24hTicker {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  highPrice: string;
  lowPrice: string;
  quoteVolume: string;
  count?: number;
}

export function isInstitutionalSpotUsdtSymbol(binanceSymbol: string, quoteVolUsd: number, tradeCount: number): boolean {
  if (!binanceSymbol.endsWith("USDT")) return false;
  const base = binanceSymbol.slice(0, -4).toUpperCase();
  if (!base || base.length > 10 || EXCLUDED_BASE_ASSETS.has(base)) return false;
  if (LEVERAGED_SUFFIX.test(base)) return false;
  if (!Number.isFinite(quoteVolUsd) || quoteVolUsd < DYNAMIC_UNIVERSE_MIN_VOL_USD) return false;
  if (!Number.isFinite(tradeCount) || tradeCount < DYNAMIC_UNIVERSE_MIN_TRADES_24H) return false;
  return true;
}

/**
 * Single-Request Institutional Universe Discovery (<= 200 lines):
 * Fetches ALL Spot USDT tickers in ONE fast Binance call (~350ms), filters strictly for
 * institutional liquidity (>=$8M 24h volume, >=5,000 trades/24h, zero stablecoins/leveraged tokens),
 * reuses existing asset_keys for watchlist/held coins, and auto-registers up to 140+ liquid cryptos.
 */
export async function refreshDynamicBinanceUniverse(db: Database.Database): Promise<LiveTickerQuote[]> {
  const existingRows = db
    .prepare(`SELECT asset_key, symbol, binance_symbol FROM crypto_assets WHERE binance_symbol IS NOT NULL`)
    .all() as Array<{ asset_key: string; symbol: string; binance_symbol: string }>;

  const watchRows = db
    .prepare(`SELECT asset_key FROM crypto_watchlist`)
    .all() as Array<{ asset_key: string }>;
  const heldRows = db
    .prepare(`SELECT asset_key FROM paper_positions WHERE qty_atomic != '0'`)
    .all() as Array<{ asset_key: string }>;

  const byBinance = new Map(existingRows.map((r) => [r.binance_symbol.toUpperCase(), r]));
  const protectedKeys = new Set([...watchRows.map((r) => r.asset_key), ...heldRows.map((r) => r.asset_key)]);

  const res = await fetch("https://data-api.binance.vision/api/v3/ticker/24hr", {
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Binance Full Universe HTTP ${res.status}`);

  const allTickers = (await res.json()) as RawBinance24hTicker[];
  const now = new Date().toISOString();

  const qualified: Array<{
    assetKey: string;
    symbol: string;
    binanceSymbol: string;
    price: number;
    chg: number;
    hi: number;
    lo: number;
    qVol: number;
    isNew: boolean;
  }> = [];

  for (const t of allTickers) {
    const symPair = (t.symbol ?? "").toUpperCase();
    if (!symPair.endsWith("USDT")) continue;
    const price = Number(t.lastPrice);
    const chg = Number(t.priceChangePercent);
    const hi = Number(t.highPrice);
    const lo = Number(t.lowPrice);
    const qVol = Number(t.quoteVolume);
    const trades24h = Number(t.count ?? 0);
    if (!Number.isFinite(price) || price <= 0) continue;

    const existing = byBinance.get(symPair);
    const isProtected = Boolean(existing && protectedKeys.has(existing.asset_key));
    if (!isProtected && !isInstitutionalSpotUsdtSymbol(symPair, qVol, trades24h)) continue;

    const base = existing?.symbol ?? symPair.slice(0, -4);
    const assetKey = existing?.asset_key ?? `binance:${base.toLowerCase()}:spot:-`;
    qualified.push({
      assetKey,
      symbol: base.toUpperCase(),
      binanceSymbol: symPair,
      price,
      chg: Number.isFinite(chg) ? chg : 0,
      hi: Number.isFinite(hi) ? hi : price,
      lo: Number.isFinite(lo) ? lo : price,
      qVol: Number.isFinite(qVol) ? qVol : 0,
      isNew: !existing,
    });
  }

  // Always keep protected coins + top liquid pairs up to DYNAMIC_UNIVERSE_MAX_ASSETS
  qualified.sort((a, b) => {
    const ap = protectedKeys.has(a.assetKey) ? 1 : 0;
    const bp = protectedKeys.has(b.assetKey) ? 1 : 0;
    if (ap !== bp) return bp - ap;
    return b.qVol - a.qVol;
  });
  const selected = qualified.slice(0, DYNAMIC_UNIVERSE_MAX_ASSETS);

  withCryptoTransaction(db, () => {
    const ins = db.prepare(
      `INSERT OR IGNORE INTO crypto_assets
       (asset_key, symbol, name, chain, contract_address, coingecko_id, binance_symbol, yahoo_symbol, asset_type, last_price_usd, price_change_24h_pct, volume_24h_usd, updated_at)
       VALUES (?, ?, ?, 'binance', '-', ?, ?, NULL, 'SPOT', ?, ?, ?, ?)`
    );
    const upd = db.prepare(
      `UPDATE crypto_assets SET last_price_usd = ?, price_change_24h_pct = ?, volume_24h_usd = ?, updated_at = ? WHERE asset_key = ?`
    );
    for (const q of selected) {
      if (q.isNew) {
        ins.run(q.assetKey, q.symbol, `${q.symbol} (Binance Spot)`, q.symbol.toLowerCase(), q.binanceSymbol, q.price, q.chg, q.qVol, now);
      }
      upd.run(q.price, q.chg, q.qVol, now, q.assetKey);
    }
  });

  return selected.map((q) => ({
    assetKey: q.assetKey,
    symbol: q.symbol,
    binanceSymbol: q.binanceSymbol,
    priceUsd: q.price,
    change24hPct: q.chg,
    high24h: q.hi,
    low24h: q.lo,
    quoteVolume24hUsd: q.qVol,
    range24hPct: q.lo > 0 ? ((q.hi - q.lo) / q.lo) * 100 : 0,
  }));
}
