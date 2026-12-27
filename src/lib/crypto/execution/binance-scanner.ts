import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";
import { computeChopAndEfficiency } from "../quant/regime-chop-filter";
import { computeMultiSpeedTsmomForecast } from "../quant/tsmom-forecast";
import { computeEarlyBreakout15m } from "../quant/early-breakout";
import { refreshDynamicBinanceUniverse } from "./binance-universe";

export interface LiveTickerQuote {
  assetKey: string;
  symbol: string;
  binanceSymbol: string;
  priceUsd: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  quoteVolume24hUsd: number;
  range24hPct: number;
}

export interface IntradayBreakoutSignal {
  assetKey: string;
  symbol: string;
  binanceSymbol: string;
  priceUsd: number;
  change24hPct: number;
  quoteVolume24hUsd: number;
  rvol1h: number;
  rsi15m: number;
  aboveVwap15m: boolean;
  atr4hPct: number;
  aboveEma50_4h: boolean;
  breakout4h: boolean;
  breakdown4h: boolean;
  chandelierStop4h: number;
  chandelierShortStop4h: number;
  explosiveScore: number;
  shortScore: number;
  takerBuyPressure?: number;
  hasCompleteHistory?: boolean;
  return15mPct?: number;
  tsmomForecast4h?: number;
  choppiness14?: number; efficiencyRatio14?: number; isChopShieldActive?: boolean;
  earlyBreakout15m?: boolean; isOverextended15m?: boolean; vwapStretchAtr?: number;
  idiosyncraticAlpha?: number; oiChange4hPct?: number | null;
  squeezeState?: "SHORT_SQUEEZE_FUEL" | "LONG_CROWD_TRAP" | "CAPITULATION_FLUSH" | "NEUTRAL";
  action: "BUY_BREAKOUT" | "SHORT_BREAKDOWN" | "HOLD_STRONG" | "WATCH" | "AVOID";
  reason: string;
}

/**
 * Fetches live 24h prices & volumes for ALL 120-140+ liquid Binance Spot USDT pairs in ONE single API call
 * (falls back gracefully to the curated watchlist if full-market ticker is unavailable).
 */
export async function refreshLiveBinanceQuotes(db: Database.Database): Promise<LiveTickerQuote[]> {
  try {
    const dyn = await refreshDynamicBinanceUniverse(db);
    if (dyn.length >= 20) return dyn;
  } catch { /* fallback to curated watchlist batch */ }
  const rows = db.prepare(
    `SELECT a.asset_key, a.symbol, a.binance_symbol FROM crypto_watchlist w
     JOIN crypto_assets a ON a.asset_key = w.asset_key WHERE a.binance_symbol IS NOT NULL`
  ).all() as Array<{ asset_key: string; symbol: string; binance_symbol: string }>;
  if (!rows.length) return [];
  const byBinance = new Map(rows.map((r) => [r.binance_symbol, r]));
  const res = await fetch(`https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(rows.map((r) => r.binance_symbol)))}`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Binance Live Ticker HTTP ${res.status}`);

  const tickers = (await res.json()) as Array<{
    symbol: string; lastPrice: string; priceChangePercent: string; highPrice: string; lowPrice: string; quoteVolume: string;
  }>;
  const now = new Date().toISOString();
  const quotes: LiveTickerQuote[] = [];

  withCryptoTransaction(db, () => {
    const upd = db.prepare(`UPDATE crypto_assets SET last_price_usd = ?, price_change_24h_pct = ?, volume_24h_usd = ?, updated_at = ? WHERE asset_key = ?`);
    for (const t of tickers) {
      const meta = byBinance.get(t.symbol);
      if (!meta) continue;
      const price = Number(t.lastPrice); const chg = Number(t.priceChangePercent);
      const hi = Number(t.highPrice); const lo = Number(t.lowPrice); const qVol = Number(t.quoteVolume);
      if (!Number.isFinite(price) || price <= 0) continue;
      upd.run(price, chg, qVol, now, meta.asset_key);
      quotes.push({
        assetKey: meta.asset_key, symbol: meta.symbol, binanceSymbol: t.symbol,
        priceUsd: price, change24hPct: chg, high24h: hi, low24h: lo, quoteVolume24hUsd: qVol,
        range24hPct: lo > 0 ? ((hi - lo) / lo) * 100 : 0,
      });
    }
  });
  return quotes;
}

/**
 * Multi-timeframe Binance scanner (15m VWAP/RSI, 1h RVOL + Taker Buy Flow, 4h EMA50/Donchian/ATR Chandelier).
 */
export async function analyzeIntradayCandidate(q: LiveTickerQuote): Promise<IntradayBreakoutSignal> {
  const safeFetch = (url: string) => fetch(url, { signal: AbortSignal.timeout(5000) }).catch(() => null);
  const [res4h, res1h, res15m] = await Promise.all([
    safeFetch(`https://data-api.binance.vision/api/v3/klines?symbol=${q.binanceSymbol}&interval=4h&limit=80`),
    safeFetch(`https://data-api.binance.vision/api/v3/klines?symbol=${q.binanceSymbol}&interval=1h&limit=30`),
    safeFetch(`https://data-api.binance.vision/api/v3/klines?symbol=${q.binanceSymbol}&interval=15m&limit=40`),
  ]);

  const nowMs = Date.now() - 1000;
  const onlyClosed = (raw: unknown): Array<Array<string | number>> =>
    Array.isArray(raw) ? (raw as Array<Array<string | number>>).filter((c) => Number(c?.[6]) > 0 && Number(c[6]) < nowMs) : [];
  const k4 = res4h?.ok ? onlyClosed(await res4h.json().catch(() => [])) : [];
  const k1 = res1h?.ok ? onlyClosed(await res1h.json().catch(() => [])) : [];
  const k15 = res15m?.ok ? onlyClosed(await res15m.json().catch(() => [])) : [];
  if (k4.length < 20 || k1.length < 10 || k15.length < 20) {
    return {
      assetKey: q.assetKey, symbol: q.symbol, binanceSymbol: q.binanceSymbol, priceUsd: q.priceUsd, change24hPct: q.change24hPct,
      quoteVolume24hUsd: q.quoteVolume24hUsd, rvol1h: 1, rsi15m: 50, aboveVwap15m: false, atr4hPct: Math.max(2, q.range24hPct * 0.5),
      aboveEma50_4h: false, breakout4h: false, breakdown4h: false, chandelierStop4h: Number((q.priceUsd * 0.92).toPrecision(6)),
      chandelierShortStop4h: Number((q.priceUsd * 1.08).toPrecision(6)), explosiveScore: 0, shortScore: 0, takerBuyPressure: 0,
      hasCompleteHistory: false, action: "AVOID", reason: "Historique 4h/1h/15m insuffisant ou timeout.",
    };
  }
  const closes4 = k4.map((c) => Number(c[4])), highs4 = k4.map((c) => Number(c[2])), lows4 = k4.map((c) => Number(c[3]));
  let rsi15m = 50, aboveVwap15m = q.change24hPct >= 0, return15mPct = 0, vwap6h = q.priceUsd;
  if (k15.length >= 20) {
    const c15 = k15.map((c) => Number(c[4]));
    const last15 = c15[c15.length - 1] ?? q.priceUsd; const prev15 = c15[c15.length - 2] ?? last15;
    const barRet15 = prev15 > 0 ? ((last15 - prev15) / prev15) * 100 : 0;
    const liveRet15 = last15 > 0 ? ((q.priceUsd - last15) / last15) * 100 : 0;
    return15mPct = Number((Math.abs(liveRet15) > Math.abs(barRet15) ? liveRet15 : barRet15).toFixed(2));
    let gains = 0; let losses = 0;
    for (let i = c15.length - 14; i < c15.length; i++) {
      const diff = c15[i] - c15[i - 1];
      if (diff > 0) gains += diff; else losses -= diff;
    }
    rsi15m = gains <= 1e-12 && losses <= 1e-12 ? 50 : losses <= 1e-12 ? 100 : Number((100 - 100 / (1 + gains / losses)).toFixed(1));
    let pv = 0; let vv = 0;
    for (const bar of k15.slice(-24)) {
      const v = Number(bar[5]);
      pv += ((Number(bar[2]) + Number(bar[3]) + Number(bar[4])) / 3) * v; vv += v;
    }
    vwap6h = vv > 0 ? pv / vv : q.priceUsd;
    aboveVwap15m = q.priceUsd >= vwap6h;
  }

  const chopMetrics = computeChopAndEfficiency(k4.map((c) => ({ high: Number(c[2]), low: Number(c[3]), close: Number(c[4]) })));
  const tsmomForecast4h = computeMultiSpeedTsmomForecast({ closes: closes4, horizons: [10, 30, 60] }).forecast;
  const early15m = computeEarlyBreakout15m(k15, q.priceUsd);
  const vwapStretchAtr = early15m.atr15mPct > 0 ? Number(((q.priceUsd - vwap6h) / (q.priceUsd * (early15m.atr15mPct / 100))).toFixed(2)) : 0;
  let ema50 = closes4[0] ?? q.priceUsd;
  for (let i = 1; i < closes4.length; i++) ema50 = closes4[i] * (2 / 51) + ema50 * (49 / 51);
  let atr = 0; const atrStart = Math.max(1, closes4.length - 14);
  for (let i = atrStart; i < closes4.length; i++) atr += Math.max(highs4[i] - lows4[i], Math.abs(highs4[i] - closes4[i - 1]), Math.abs(lows4[i] - closes4[i - 1]));
  atr /= Math.max(1, closes4.length - atrStart);
  const atr4hPct = q.priceUsd > 0 ? (atr / q.priceUsd) * 100 : 3;
  const donchianHigh20 = highs4.slice(-20).length ? Math.max(...highs4.slice(-20)) : q.high24h;
  const donchianLow20 = lows4.slice(-20).length ? Math.min(...lows4.slice(-20)) : q.low24h;
  const chandelierStop4h = Math.max(q.priceUsd * 0.78, Math.min(q.priceUsd * 0.96, Math.max(...highs4.slice(-22)) - 2.6 * atr));
  const chandelierShortStop4h = Math.min(q.priceUsd * 1.22, Math.max(q.priceUsd * 1.04, Math.min(...lows4.slice(-22)) + 2.6 * atr));

  const vols1 = k1.map((c) => Number(c[5]));
  const lastVol1 = vols1[vols1.length - 1] ?? 0;
  const avgVol20 = vols1.slice(-21, -1).reduce((a, b) => a + b, 0) / Math.max(1, vols1.slice(-21, -1).length);
  const rvol1h = avgVol20 > 0 ? lastVol1 / avgVol20 : 1;
  const recent1h = k1.slice(-3);
  const qVolSum = recent1h.reduce((s, c) => s + Number(c[7] ?? 0), 0);
  const takerBuyQVolSum = recent1h.reduce((s, c) => s + Number(c[10] ?? 0), 0);
  const takerBuyPressure = qVolSum > 0 ? Number(Math.max(-1, Math.min(1, (2 * takerBuyQVolSum) / qVolSum - 1)).toFixed(3)) : 0;

  const aboveEma50_4h = q.priceUsd > ema50;
  const breakout4h = q.priceUsd >= donchianHigh20 * 0.995;
  const breakdown4h = q.priceUsd <= donchianLow20 * 1.005;
  const score = Math.min(100, Math.max(0, Math.round(
    (aboveEma50_4h ? 22 : 0) + (aboveVwap15m ? 14 : 0) + (breakout4h ? 24 : early15m.earlyBreakout15m ? 18 : 0) +
    Math.min(18, Math.max(0, (rvol1h - 0.8) * 14)) + Math.min(14, Math.max(0, q.change24hPct * 1.6)) + (rsi15m >= 52 && rsi15m <= 74 ? 8 : 0) - (early15m.isOverextended15m ? 14 : 0)
  )));
  const shortScore = Math.min(100, Math.max(0, Math.round(
    (!aboveEma50_4h ? 24 : 0) + (!aboveVwap15m ? 16 : 0) + (breakdown4h ? 22 : 0) +
    Math.min(16, Math.max(0, (rvol1h - 0.8) * 14)) + Math.min(14, Math.max(0, -q.change24hPct * 2.0)) + (rsi15m <= 46 && rsi15m >= 24 ? 8 : 0)
  )));

  let action: IntradayBreakoutSignal["action"] = "WATCH"; let reason = "En attente d'un signal propre 15m/1h/4h.";
  if (q.quoteVolume24hUsd < 1_000_000 || k4.length < 65) {
    action = "AVOID"; reason = k4.length < 65 ? "Listing trop récent (< 65 bougies 4h) — exclu par sécurité." : "Liquidité 24h < 1 M$ (risque de slippage excessif).";
  } else if (aboveEma50_4h && aboveVwap15m && !early15m.isOverextended15m && (breakout4h || early15m.earlyBreakout15m || score >= 62) && (rvol1h >= 1.15 || early15m.earlyBreakout15m)) {
    action = "BUY_BREAKOUT"; reason = `LONG 15m/4h : ${early15m.earlyBreakout15m ? "cassure précoce 4h/15m, " : ""}au-dessus EMA50 & VWAP 15m, RVOL ${rvol1h.toFixed(2)}×, RSI15m ${rsi15m} (stop ${chandelierStop4h.toPrecision(5)} $).`;
  } else if (!aboveEma50_4h && !aboveVwap15m && (breakdown4h || shortScore >= 58) && q.change24hPct <= -2.2) {
    action = "SHORT_BREAKDOWN"; reason = `SHORT 15m/4h : sous EMA50 & VWAP 15m (${q.change24hPct.toFixed(1)} %/24h, RSI15m ${rsi15m}), stop short à ${chandelierShortStop4h.toPrecision(5)} $.`;
  } else if (aboveEma50_4h && q.change24hPct >= 2.5) {
    action = "HOLD_STRONG"; reason = `Tendance 4h haussière (+${q.change24hPct.toFixed(1)} % / 24h), stop suiveur à ${chandelierStop4h.toPrecision(5)} $.`;
  } else if (!aboveEma50_4h) { action = "AVOID"; reason = "Structure baissière sous EMA50 4h (surveillance Short si cassure VWAP 15m)."; }

  return {
    assetKey: q.assetKey, symbol: q.symbol, binanceSymbol: q.binanceSymbol, priceUsd: q.priceUsd,
    change24hPct: Number(q.change24hPct.toFixed(2)), quoteVolume24hUsd: q.quoteVolume24hUsd,
    rvol1h: Number(rvol1h.toFixed(2)), rsi15m, aboveVwap15m, atr4hPct: Number(atr4hPct.toFixed(2)),
    aboveEma50_4h, breakout4h, breakdown4h, chandelierStop4h: Number(chandelierStop4h.toPrecision(6)),
    chandelierShortStop4h: Number(chandelierShortStop4h.toPrecision(6)), explosiveScore: score,
    shortScore, takerBuyPressure, return15mPct, tsmomForecast4h,
    choppiness14: chopMetrics.choppiness14, efficiencyRatio14: chopMetrics.efficiencyRatio14,
    isChopShieldActive: chopMetrics.isChopShieldActive, earlyBreakout15m: early15m.earlyBreakout15m, isOverextended15m: early15m.isOverextended15m, vwapStretchAtr, hasCompleteHistory: k4.length >= 65, action, reason,
  };
}
