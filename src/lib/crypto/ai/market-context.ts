import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { CryptoSector, DEFAULT_CRYPTO_WATCHLIST } from "../db/schema";
import {
  fetchCryptoDailyBars,
  getCryptoBars,
  syncCryptoDerivatives,
  syncCryptoMacroAndOnChain,
  upsertCryptoBars,
} from "../providers/market";
import { syncCryptoNewsFeeds } from "../news/feeds";
import { syncSocialMoodAndCrowdPositioning } from "../news/social-mood";
import { computeCryptoScienceSnapshot } from "../quant/science-engine";
import { MlFeatureVector } from "../quant/online-ml";
import { IntradayBreakoutSignal, LiveTickerQuote } from "../execution/live-autopilot";
import { OrderBookMicro } from "./brains/types";

export const SECTOR_BY_SYM = new Map<string, CryptoSector>(
  DEFAULT_CRYPTO_WATCHLIST.map((w) => [w.symbol.toUpperCase(), w.sector])
);

export async function fetchOrderBookMicro(binanceSymbol: string): Promise<OrderBookMicro | null> {
  try {
    const res = await fetch(
      `https://data-api.binance.vision/api/v3/depth?symbol=${encodeURIComponent(binanceSymbol)}&limit=20`,
      { signal: AbortSignal.timeout(5500) }
    );
    if (!res.ok) return null;
    const json = (await res.json()) as { bids?: Array<[string, string]>; asks?: Array<[string, string]> };
    const bids = json.bids ?? [];
    const asks = json.asks ?? [];
    if (!bids.length || !asks.length) return null;

    const bestBid = Number(bids[0][0]);
    const bestAsk = Number(asks[0][0]);
    const mid = (bestBid + bestAsk) / 2;
    const spreadBps = mid > 0 ? ((bestAsk - bestBid) / mid) * 10_000 : 0;
    const bidUsd = bids.reduce((a, [p, q]) => a + Number(p) * Number(q), 0);
    const askUsd = asks.reduce((a, [p, q]) => a + Number(p) * Number(q), 0);
    const imb = bidUsd + askUsd > 0 ? (bidUsd - askUsd) / (bidUsd + askUsd) : 0;

    return {
      bidAskImbalance: Number(imb.toFixed(3)),
      spreadBps: Number(spreadBps.toFixed(2)),
      top20BidUsd: Math.round(bidUsd),
      top20AskUsd: Math.round(askUsd),
    };
  } catch {
    return null;
  }
}

export async function maybeRefreshNewsAndMacro(
  db: Database.Database,
  topAssets: Array<{ assetKey: string; binanceSymbol: string }>,
  force = false
): Promise<boolean> {
  const row = db
    .prepare("SELECT value FROM crypto_config WHERE key = 'last_auto_news_sync'")
    .get() as { value: string } | undefined;
  const elapsedMin = row ? (Date.now() - new Date(row.value).getTime()) / 60_000 : 999;
  if (!force && elapsedMin < 8) return false;

  await Promise.allSettled([
    syncCryptoNewsFeeds(db),
    syncSocialMoodAndCrowdPositioning(db),
    syncCryptoMacroAndOnChain(db),
    ...topAssets.slice(0, 8).map((a) => syncCryptoDerivatives(db, a.assetKey, a.binanceSymbol)),
  ]);

  const now = new Date().toISOString();
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO crypto_config (key, value, updated_at) VALUES ('last_auto_news_sync', ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(now, now);
  });
  return true;
}

export function computeSectorPerf24h(
  quotes: LiveTickerQuote[]
): Record<string, { avg24hPct: number; leaders: string[] }> {
  const buckets = new Map<CryptoSector, Array<{ sym: string; chg: number }>>();
  for (const q of quotes) {
    const sec = SECTOR_BY_SYM.get(q.symbol.toUpperCase()) ?? "OTHER";
    const arr = buckets.get(sec) ?? [];
    arr.push({ sym: q.symbol, chg: q.change24hPct });
    buckets.set(sec, arr);
  }
  const out: Record<string, { avg24hPct: number; leaders: string[] }> = {};
  for (const [sec, list] of buckets.entries()) {
    const avg = list.reduce((a, x) => a + x.chg, 0) / Math.max(1, list.length);
    const leaders = [...list]
      .sort((a, b) => b.chg - a.chg)
      .slice(0, 2)
      .map((x) => `${x.sym} (${x.chg >= 0 ? "+" : ""}${x.chg.toFixed(1)}%)`);
    out[sec] = { avg24hPct: Number(avg.toFixed(2)), leaders };
  }
  return out;
}

export function createCanonicalMlFeatureResolver(params: {
  db: Database.Database;
  orderBooks: Map<string, OrderBookMicro>;
  dispersionPct: number;
  btcChange24hPct: number;
  currentFearGreed: number;
}): (sig: IntradayBreakoutSignal) => MlFeatureVector {
  const cache = new Map<string, MlFeatureVector>();
  return (sig: IntradayBreakoutSignal): MlFeatureVector => {
    const key = sig.symbol.toUpperCase();
    const hit = cache.get(key);
    if (hit) return hit;

    const ob = params.orderBooks.get(sig.binanceSymbol);
    const der = params.db
      .prepare("SELECT funding_rate FROM crypto_derivatives WHERE asset_key = ? ORDER BY observed_at DESC LIMIT 1")
      .get(sig.assetKey) as { funding_rate: number | null } | undefined;
    const fundingPct = der?.funding_rate != null ? Number((der.funding_rate * 100).toFixed(4)) : null;
    const dailyBars = getCryptoBars(params.db, sig.assetKey, "1d", 260);
    const snap =
      dailyBars.length >= 60
        ? computeCryptoScienceSnapshot({ assetKey: sig.assetKey, symbol: sig.symbol, bars: dailyBars })
        : null;

    const emaSign = sig.aboveEma50_4h ? 1 : -1;
    const vwapSign = sig.aboveVwap15m ? 1 : -1;
    const vec: MlFeatureVector = {
      rvol1h: sig.rvol1h,
      atr4hPct: sig.atr4hPct,
      breakout4h: sig.breakout4h ? 1 : 0,
      breakdown4h: sig.breakdown4h ? 1 : 0,
      aboveEma50_4h: sig.aboveEma50_4h ? 1 : 0,
      aboveVwap15m: sig.aboveVwap15m ? 1 : 0,
      rsi15m: sig.rsi15m,
      orderbookImbalance: ob?.bidAskImbalance ?? 0,
      fundingPct: fundingPct ?? 0,
      fundingKnown: fundingPct !== null ? 1 : 0,
      dispersionPct: params.dispersionPct,
      btc24hPct: params.btcChange24hPct,
      kalmanVelPct: snap?.kalman.value.velocityDailyPct ?? 0,
      hurst: snap?.hurst.value.hurst ?? 0.5,
      fearGreed: params.currentFearGreed,
      relStrengthBtcPct: Number((sig.change24hPct - params.btcChange24hPct).toFixed(2)),
      takerBuyPressure: sig.takerBuyPressure ?? 0,
      trendRegimeInteraction: Number(
        Math.max(-2, Math.min(2, ((emaSign + vwapSign) / 2) * (params.btcChange24hPct / 5))).toFixed(3)
      ),
    };
    cache.set(key, vec);
    return vec;
  };
}

export async function hydrateTopCandidatesContext(
  db: Database.Database,
  topCandidates: IntradayBreakoutSignal[],
  emit: (step: string, detail: string, pct: number) => void
): Promise<Map<string, OrderBookMicro>> {
  const missingDaily = topCandidates.filter((s) => getCryptoBars(db, s.assetKey, "1d", 80).length < 60).slice(0, 4);
  if (missingDaily.length > 0) {
    emit("daily_backfill", `Backfill 1j (${missingDaily.map((m) => m.symbol).join(", ")}) pour Hurst/Kalman/GARCH...`, 48);
    await Promise.allSettled(
      missingDaily.map(async (m) => {
        const bars = await fetchCryptoDailyBars({ binanceSymbol: m.binanceSymbol, limit: 260 });
        if (bars.length > 0) upsertCryptoBars(db, m.assetKey, "1d", bars);
      })
    );
  }
  emit("orderbook", `Lecture du carnet d'ordres Binance (Imbalance & Spread) sur le Top ${topCandidates.length}...`, 56);
  const orderBooks = new Map<string, OrderBookMicro>();
  await Promise.all(
    topCandidates.map(async (s) => {
      const ob = await fetchOrderBookMicro(s.binanceSymbol);
      if (ob) orderBooks.set(s.binanceSymbol, ob);
    })
  );
  return orderBooks;
}

