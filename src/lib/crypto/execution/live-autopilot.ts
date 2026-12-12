import Database from "better-sqlite3";
import { atomicToFloat, withCryptoTransaction } from "../db/client";
import { executePaperOrder, getPaperPortfolioProjection, PaperPortfolioProjection } from "./paper-engine";

export interface LiveTickerQuote {
  assetKey: string;
  symbol: string;
  binanceSymbol: string;
  priceUsd: number;
  change24hPct: number;
  high24h: number;
  low24h: number;
  quoteVolume24hUsd: number;
  range24hPct: number; // (high-low)/low -> explosiveness proxy
}

export interface IntradayBreakoutSignal {
  assetKey: string;
  symbol: string;
  binanceSymbol: string;
  priceUsd: number;
  change24hPct: number;
  quoteVolume24hUsd: number;
  rvol1h: number; // Relative volume 1h vs 20h average
  rsi15m: number; // 15m micro RSI(14)
  aboveVwap15m: boolean; // Live price > 15m rolling VWAP (micro bullish vs bearish)
  atr4hPct: number;
  aboveEma50_4h: boolean;
  breakout4h: boolean; // Close > 20-bar 4h high
  breakdown4h: boolean; // Close < 20-bar 4h low
  chandelierStop4h: number; // Long trailing stop (below price)
  chandelierShortStop4h: number; // Short trailing stop (above price)
  explosiveScore: number; // 0..100 Long momentum/breakout score
  shortScore: number; // 0..100 Short breakdown score
  takerBuyPressure?: number; // Aggressive taker buy flow in [-1, +1] from 1h klines
  action: "BUY_BREAKOUT" | "SHORT_BREAKDOWN" | "HOLD_STRONG" | "WATCH" | "AVOID";
  reason: string;
}

export interface Operational30DayTracker {
  startedAt: string;
  daysElapsed: number;
  targetDays: number;
  progressPct: number;
  totalCyclesRun: number;
  totalTrades: number;
  profitUsd: number;
  profitPct: number;
  maxDrawdownPct: number;
  readinessChecks: Array<{ label: string; passed: boolean; detail: string }>;
  verdict: "EN_VALIDATION_30J" | "PRET_POUR_PASSAGE_REEL" | "AJUSTEMENT_REQUIS";
}

export interface AutoPilotCycleResult {
  runAt: string;
  regime: "ATTACK_HIGH_DISPERSION" | "ATTACK_MODERATE" | "DEFENSIVE_CASH";
  dispersionPct: number;
  btcChange24hPct: number;
  actionsTaken: string[];
  ordersExecuted: number;
  stopsRaised: number;
  signals: IntradayBreakoutSignal[];
  portfolio: PaperPortfolioProjection;
  tracker30d: Operational30DayTracker;
}

/**
 * Fetches live 24h prices & volumes for ALL watchlist Binance pairs in ONE single fast API call!
 */
export async function refreshLiveBinanceQuotes(db: Database.Database): Promise<LiveTickerQuote[]> {
  const rows = db
    .prepare(
      `SELECT a.asset_key, a.symbol, a.binance_symbol
       FROM crypto_watchlist w
       JOIN crypto_assets a ON a.asset_key = w.asset_key
       WHERE a.binance_symbol IS NOT NULL`
    )
    .all() as Array<{ asset_key: string; symbol: string; binance_symbol: string }>;

  if (!rows.length) return [];
  const byBinance = new Map(rows.map((r) => [r.binance_symbol, r]));
  const symbolsParam = encodeURIComponent(JSON.stringify(rows.map((r) => r.binance_symbol)));

  const res = await fetch(`https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${symbolsParam}`, {
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    throw new Error(`Binance Live Ticker HTTP ${res.status}`);
  }

  const tickers = (await res.json()) as Array<{
    symbol: string;
    lastPrice: string;
    priceChangePercent: string;
    highPrice: string;
    lowPrice: string;
    quoteVolume: string;
  }>;

  const now = new Date().toISOString();
  const quotes: LiveTickerQuote[] = [];

  withCryptoTransaction(db, () => {
    const upd = db.prepare(
      `UPDATE crypto_assets
       SET last_price_usd = ?, price_change_24h_pct = ?, volume_24h_usd = ?, updated_at = ?
       WHERE asset_key = ?`
    );
    for (const t of tickers) {
      const meta = byBinance.get(t.symbol);
      if (!meta) continue;
      const price = Number(t.lastPrice);
      const chg = Number(t.priceChangePercent);
      const hi = Number(t.highPrice);
      const lo = Number(t.lowPrice);
      const qVol = Number(t.quoteVolume);
      if (!Number.isFinite(price) || price <= 0) continue;
      upd.run(price, chg, qVol, now, meta.asset_key);
      quotes.push({
        assetKey: meta.asset_key,
        symbol: meta.symbol,
        binanceSymbol: t.symbol,
        priceUsd: price,
        change24hPct: chg,
        high24h: hi,
        low24h: lo,
        quoteVolume24hUsd: qVol,
        range24hPct: lo > 0 ? ((hi - lo) / lo) * 100 : 0,
      });
    }
  });

  return quotes;
}

/**
 * Fetches 4h and 1h Binance klines for a single explosive candidate to compute:
 * - 4h structural EMA50 & 20-bar Donchian breakout + ATR14 Chandelier Stop (2.8x ATR)
 * - 1h Relative Volume (RVOL) confirmation (> 1.5x)
 */
async function analyzeIntradayCandidate(q: LiveTickerQuote): Promise<IntradayBreakoutSignal> {
  const safeFetch = (url: string) =>
    fetch(url, { signal: AbortSignal.timeout(12000) }).catch(() => null);

  const [res4h, res1h, res15m] = await Promise.all([
    safeFetch(`https://data-api.binance.vision/api/v3/klines?symbol=${q.binanceSymbol}&interval=4h&limit=80`),
    safeFetch(`https://data-api.binance.vision/api/v3/klines?symbol=${q.binanceSymbol}&interval=1h&limit=30`),
    safeFetch(`https://data-api.binance.vision/api/v3/klines?symbol=${q.binanceSymbol}&interval=15m&limit=40`),
  ]);

  if (!res4h?.ok || !res1h?.ok) {
    return {
      assetKey: q.assetKey,
      symbol: q.symbol,
      binanceSymbol: q.binanceSymbol,
      priceUsd: q.priceUsd,
      change24hPct: q.change24hPct,
      quoteVolume24hUsd: q.quoteVolume24hUsd,
      rvol1h: 1,
      rsi15m: 50,
      aboveVwap15m: q.change24hPct >= 0,
      atr4hPct: Math.max(2, q.range24hPct * 0.5),
      aboveEma50_4h: q.change24hPct > 0,
      breakout4h: false,
      breakdown4h: false,
      chandelierStop4h: Number((q.priceUsd * 0.92).toPrecision(6)),
      chandelierShortStop4h: Number((q.priceUsd * 1.08).toPrecision(6)),
      explosiveScore: 30,
      shortScore: 30,
      action: "WATCH",
      reason: "Données intraday partielles (timeout réseau) — surveillance uniquement.",
    };
  }

  const k4 = (await res4h.json().catch(() => [])) as Array<Array<string | number>>;
  const k1 = (await res1h.json().catch(() => [])) as Array<Array<string | number>>;
  const k15 = res15m?.ok ? ((await res15m.json().catch(() => [])) as Array<Array<string | number>>) : [];

  const closes4 = k4.map((c) => Number(c[4]));
  const highs4 = k4.map((c) => Number(c[2]));
  const lows4 = k4.map((c) => Number(c[3]));

  // 15m micro RSI(14) & rolling 24-bar (6h) VWAP
  let rsi15m = 50;
  let aboveVwap15m = q.change24hPct >= 0;
  if (k15.length >= 20) {
    const c15 = k15.map((c) => Number(c[4]));
    let gains = 0;
    let losses = 0;
    for (let i = c15.length - 14; i < c15.length; i++) {
      const diff = c15[i] - c15[i - 1];
      if (diff > 0) gains += diff;
      else losses -= diff;
    }
    const rs = losses > 1e-12 ? gains / losses : 100;
    rsi15m = Number((100 - 100 / (1 + rs)).toFixed(1));

    let pv = 0;
    let vv = 0;
    for (const bar of k15.slice(-24)) {
      const tp = (Number(bar[2]) + Number(bar[3]) + Number(bar[4])) / 3;
      const v = Number(bar[5]);
      pv += tp * v;
      vv += v;
    }
    const vwap15 = vv > 0 ? pv / vv : q.priceUsd;
    aboveVwap15m = q.priceUsd >= vwap15;
  }

  // EMA 50 on 4h
  let ema50 = closes4[0] ?? q.priceUsd;
  const k50 = 2 / 51;
  for (let i = 1; i < closes4.length; i++) {
    ema50 = closes4[i] * k50 + ema50 * (1 - k50);
  }

  // ATR 14 on 4h
  let atr = 0;
  const atrStart = Math.max(1, closes4.length - 14);
  for (let i = atrStart; i < closes4.length; i++) {
    const tr = Math.max(
      highs4[i] - lows4[i],
      Math.abs(highs4[i] - closes4[i - 1]),
      Math.abs(lows4[i] - closes4[i - 1])
    );
    atr += tr;
  }
  atr = atr / Math.max(1, closes4.length - atrStart);
  const atr4hPct = q.priceUsd > 0 ? (atr / q.priceUsd) * 100 : 3;

  // 20-bar 4h Donchian high & low (excluding current incomplete candle)
  const prevHighs20 = highs4.slice(-21, -1);
  const prevLows20 = lows4.slice(-21, -1);
  const donchianHigh20 = prevHighs20.length ? Math.max(...prevHighs20) : q.high24h;
  const donchianLow20 = prevLows20.length ? Math.min(...prevLows20) : q.low24h;
  const highest22 = Math.max(...highs4.slice(-22));
  const lowest22 = Math.min(...lows4.slice(-22));
  const chandelierStop4h = Math.max(q.priceUsd * 0.78, Math.min(q.priceUsd * 0.96, highest22 - 2.6 * atr));
  const chandelierShortStop4h = Math.min(q.priceUsd * 1.22, Math.max(q.priceUsd * 1.04, lowest22 + 2.6 * atr));

  // 1h Relative Volume + Aggressive Taker Buy Flow (2 * takerBuyQuoteVol / quoteVol - 1 in [-1, +1])
  const vols1 = k1.map((c) => Number(c[5]));
  const lastVol1 = vols1[vols1.length - 2] ?? vols1[vols1.length - 1] ?? 0;
  const avgVol20 =
    vols1.slice(-22, -2).reduce((a, b) => a + b, 0) / Math.max(1, vols1.slice(-22, -2).length);
  const rvol1h = avgVol20 > 0 ? lastVol1 / avgVol20 : 1;
  const recent1h = k1.slice(-3);
  const qVolSum = recent1h.reduce((s, c) => s + Number(c[7] ?? 0), 0);
  const takerBuyQVolSum = recent1h.reduce((s, c) => s + Number(c[10] ?? 0), 0);
  const takerBuyPressure =
    qVolSum > 0 ? Number(Math.max(-1, Math.min(1, (2 * takerBuyQVolSum) / qVolSum - 1)).toFixed(3)) : 0;

  const aboveEma50_4h = q.priceUsd > ema50;
  const breakout4h = q.priceUsd >= donchianHigh20 * 0.995;
  const breakdown4h = q.priceUsd <= donchianLow20 * 1.005;
  const liquidOk = q.quoteVolume24hUsd >= 5_000_000;

  // Composite Long Velocity Score (0..100)
  const score = Math.min(
    100,
    Math.max(
      0,
      Math.round(
        (aboveEma50_4h ? 22 : 0) +
          (aboveVwap15m ? 14 : 0) +
          (breakout4h ? 24 : 0) +
          Math.min(18, Math.max(0, (rvol1h - 0.8) * 14)) +
          Math.min(14, Math.max(0, q.change24hPct * 1.6)) +
          (rsi15m >= 52 && rsi15m <= 74 ? 8 : 0)
      )
    )
  );

  // Composite Short Breakdown Score (0..100)
  const shortScore = Math.min(
    100,
    Math.max(
      0,
      Math.round(
        (!aboveEma50_4h ? 24 : 0) +
          (!aboveVwap15m ? 16 : 0) +
          (breakdown4h ? 22 : 0) +
          Math.min(16, Math.max(0, (rvol1h - 0.8) * 14)) +
          Math.min(14, Math.max(0, -q.change24hPct * 2.0)) +
          (rsi15m <= 46 && rsi15m >= 24 ? 8 : 0)
      )
    )
  );

  let action: IntradayBreakoutSignal["action"] = "WATCH";
  let reason = "En attente d'un signal propre 15m/1h/4h.";
  if (!liquidOk) {
    action = "AVOID";
    reason = "Liquidité 24h < 5 M$ (risque de slippage excessif).";
  } else if (aboveEma50_4h && aboveVwap15m && (breakout4h || score >= 62) && rvol1h >= 1.15 && q.change24hPct < 28) {
    action = "BUY_BREAKOUT";
    reason = `LONG 15m/4h : au-dessus EMA50 & VWAP 15m, RVOL ${rvol1h.toFixed(2)}×, RSI15m ${rsi15m} (stop ${chandelierStop4h.toPrecision(5)} $).`;
  } else if (!aboveEma50_4h && !aboveVwap15m && (breakdown4h || shortScore >= 58) && q.change24hPct <= -2.2) {
    action = "SHORT_BREAKDOWN";
    reason = `SHORT 15m/4h : sous EMA50 & VWAP 15m (${q.change24hPct.toFixed(1)} %/24h, RSI15m ${rsi15m}), stop short à ${chandelierShortStop4h.toPrecision(5)} $.`;
  } else if (aboveEma50_4h && q.change24hPct >= 2.5) {
    action = "HOLD_STRONG";
    reason = `Tendance 4h haussière (+${q.change24hPct.toFixed(1)} % / 24h), stop suiveur à ${chandelierStop4h.toPrecision(5)} $.`;
  } else if (!aboveEma50_4h) {
    action = "AVOID";
    reason = "Structure baissière sous EMA50 4h (surveillance Short si cassure VWAP 15m).";
  }

  return {
    assetKey: q.assetKey,
    symbol: q.symbol,
    binanceSymbol: q.binanceSymbol,
    priceUsd: q.priceUsd,
    change24hPct: Number(q.change24hPct.toFixed(2)),
    quoteVolume24hUsd: q.quoteVolume24hUsd,
    rvol1h: Number(rvol1h.toFixed(2)),
    rsi15m,
    aboveVwap15m,
    atr4hPct: Number(atr4hPct.toFixed(2)),
    aboveEma50_4h,
    breakout4h,
    breakdown4h,
    chandelierStop4h: Number(chandelierStop4h.toPrecision(6)),
    chandelierShortStop4h: Number(chandelierShortStop4h.toPrecision(6)),
    explosiveScore: score,
    shortScore,
    takerBuyPressure,
    action,
    reason,
  };
}

export function recordLiveEquitySnapshot(
  db: Database.Database,
  proj: PaperPortfolioProjection,
  regime: string
): void {
  const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));
  const profitPct =
    proj.initialVirtualEquityUsd > 0
      ? Number(((profitUsd / proj.initialVirtualEquityUsd) * 100).toFixed(2))
      : 0;
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO paper_equity_history
       (recorded_at, total_equity_usd, cash_usd, positions_value_usd, profit_usd, profit_pct, open_positions_count, market_regime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      new Date().toISOString(),
      proj.totalEquityUsd,
      proj.cashUsd,
      proj.positionsValueUsd,
      profitUsd,
      profitPct,
      proj.positions.length,
      regime
    );
  });
}

export function compute30DayOperationalTracker(
  db: Database.Database,
  proj: PaperPortfolioProjection
): Operational30DayTracker {
  const firstEntry = db
    .prepare("SELECT MIN(created_at) AS first_at FROM paper_ledger_entries")
    .get() as { first_at: string | null };
  const startedAt = firstEntry.first_at ?? new Date().toISOString();
  const daysElapsed = Math.max(
    1,
    Math.min(30, Math.ceil((Date.now() - new Date(startedAt).getTime()) / 86_400_000))
  );
  const totalCycles = (
    db.prepare("SELECT COUNT(*) AS c FROM paper_autopilot_logs").get() as { c: number }
  ).c;
  const totalTrades = (
    db.prepare("SELECT COUNT(*) AS c FROM paper_orders WHERE status = 'FILLED'").get() as { c: number }
  ).c;

  const profitUsd = Number((proj.totalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2));
  const profitPct =
    proj.initialVirtualEquityUsd > 0
      ? Number(((profitUsd / proj.initialVirtualEquityUsd) * 100).toFixed(2))
      : 0;

  const minEqRow = db
    .prepare("SELECT MIN(profit_pct) AS min_p FROM paper_equity_history")
    .get() as { min_p: number | null };
  const maxDrawdownPct = Number(Math.min(0, proj.drawdownFromInitialPct, minEqRow.min_p ?? 0).toFixed(2));

  const checks = [
    {
      label: "Durée d'observation live ≥ 30 jours",
      passed: daysElapsed >= 30,
      detail: `Jour ${daysElapsed} / 30`,
    },
    {
      label: "Nombre de trades simulés ≥ 15",
      passed: totalTrades >= 15,
      detail: `${totalTrades} / 15 ordres exécutés`,
    },
    {
      label: "Profit net positif après frais & slippage",
      passed: profitUsd > 0,
      detail: `${profitUsd >= 0 ? "+" : ""}${profitUsd.toFixed(2)} $ (${profitPct >= 0 ? "+" : ""}${profitPct.toFixed(2)} %)`,
    },
    {
      label: "Drawdown maîtrisé (> −30 %)",
      passed: maxDrawdownPct > -30,
      detail: `${maxDrawdownPct.toFixed(1)} %`,
    },
    {
      label: "Intégrité comptable partie double",
      passed: proj.invariantBalanced,
      detail: proj.invariantBalanced ? "Équilibré au micro-dollar" : "Erreur comptable",
    },
  ];

  const allPassed = checks.every((c) => c.passed);
  const verdict: Operational30DayTracker["verdict"] = allPassed
    ? "PRET_POUR_PASSAGE_REEL"
    : maxDrawdownPct <= -30
    ? "AJUSTEMENT_REQUIS"
    : "EN_VALIDATION_30J";

  return {
    startedAt,
    daysElapsed,
    targetDays: 30,
    progressPct: Math.min(100, Math.round((daysElapsed / 30) * 100)),
    totalCyclesRun: totalCycles,
    totalTrades,
    profitUsd,
    profitPct,
    maxDrawdownPct,
    readinessChecks: checks,
    verdict,
  };
}

/**
 * Runs 1 complete LIVE Simulation Auto-Pilot cycle:
 * 1) Fetches live Binance 24h prices for all 32+ cryptos
 * 2) Computes Cross-Sectional Dispersion & BTC regime
 * 3) Scans top 10 most explosive/liquid coins on 1h+4h candles
 * 4) Ratchets up Chandelier Trailing Stops on open positions & auto-sells if stop breached
 * 5) Auto-buys confirmed 1h/4h breakouts (up to 3 concentrated positions, inverse-ATR Convexity sizing)
 * 6) Records live equity point & updates 30-day operational tracker
 */
export async function runLiveAutoPilotCycle(
  db: Database.Database,
  options: { executeTrades?: boolean; maxOpenPositions?: number } = {}
): Promise<AutoPilotCycleResult> {
  const executeTrades = options.executeTrades ?? true;
  const maxOpenPositions = options.maxOpenPositions ?? 3;
  const now = new Date().toISOString();

  const quotes = await refreshLiveBinanceQuotes(db);
  const btcQuote = quotes.find((q) => q.symbol === "BTC");
  const btcChg = btcQuote?.change24hPct ?? 0;

  // Empirical 2025/2026 Quant Filter: Cross-Sectional Return Dispersion across altcoins
  const chgs = quotes.map((q) => q.change24hPct);
  const meanChg = chgs.length ? chgs.reduce((a, b) => a + b, 0) / chgs.length : 0;
  const dispersionPct =
    chgs.length > 1
      ? Math.sqrt(chgs.reduce((acc, c) => acc + Math.pow(c - meanChg, 2), 0) / chgs.length)
      : 0;

  // Sweet-spot dispersion (2.5%..12%) + BTC not crashing (> -3.5%) = Attack mode
  const regime: AutoPilotCycleResult["regime"] =
    btcChg < -3.5
      ? "DEFENSIVE_CASH"
      : dispersionPct >= 2.5 && btcChg >= -1.0
      ? "ATTACK_HIGH_DISPERSION"
      : "ATTACK_MODERATE";

  // Pick top 10 liquid + explosive coins (plus any currently held positions!) for 1h/4h deep scan
  const projBefore = getPaperPortfolioProjection(db);
  const heldKeys = new Set(projBefore.positions.map((p) => p.assetKey));
  const candidates = quotes
    .filter((q) => q.quoteVolume24hUsd >= 5_000_000 || heldKeys.has(q.assetKey))
    .sort((a, b) => {
      const aHeld = heldKeys.has(a.assetKey) ? 1000 : 0;
      const bHeld = heldKeys.has(b.assetKey) ? 1000 : 0;
      // Rank by absolute move + range so BOTH explosive pumps (Long) AND sharp dumps (Short) are scanned!
      return (
        bHeld + b.range24hPct + Math.abs(b.change24hPct) - (aHeld + a.range24hPct + Math.abs(a.change24hPct))
      );
    })
    .slice(0, 10);

  // Scan in controlled batches of 5 (avoids 30-request burst timeouts on Binance)
  const rawSignals: IntradayBreakoutSignal[] = [];
  for (let i = 0; i < candidates.length; i += 5) {
    const batch = candidates.slice(i, i + 5);
    const settled = await Promise.allSettled(batch.map(analyzeIntradayCandidate));
    for (const r of settled) {
      if (r.status === "fulfilled") rawSignals.push(r.value);
    }
  }
  const signals = rawSignals.sort(
    (a, b) => Math.max(b.explosiveScore, b.shortScore) - Math.max(a.explosiveScore, a.shortScore)
  );
  const sigByKey = new Map(signals.map((s) => [s.assetKey, s]));

  const actionsTaken: string[] = [];
  let ordersExecuted = 0;
  let stopsRaised = 0;

  // Step A: Manage open positions (ratchet Chandelier Stop for LONG up / SHORT down + auto-exit if breached)
  for (const pos of projBefore.positions) {
    const sig = sigByKey.get(pos.assetKey);
    const livePrice = sig?.priceUsd ?? pos.lastPriceUsd;
    const isShort = pos.direction === "SHORT";
    const currentStop = pos.stopLossUsd ?? 0;

    let activeStop = currentStop;
    if (!isShort) {
      const newChandelier = sig?.chandelierStop4h ?? livePrice * 0.92;
      if (newChandelier > currentStop * 1.002 && livePrice > newChandelier) {
        activeStop = newChandelier;
        if (executeTrades) {
          withCryptoTransaction(db, () => {
            db.prepare("UPDATE paper_positions SET stop_loss_usd = ?, updated_at = ? WHERE asset_key = ?").run(
              newChandelier,
              now,
              pos.assetKey
            );
          });
          stopsRaised++;
          actionsTaken.push(`Trailing Stop LONG ${pos.symbol} remonté à ${newChandelier.toPrecision(5)} $.`);
        }
      } else {
        activeStop = Math.max(currentStop, newChandelier > livePrice ? currentStop : newChandelier);
      }
    } else {
      const newShortChandelier = sig?.chandelierShortStop4h ?? livePrice * 1.08;
      if ((currentStop === 0 || newShortChandelier < currentStop * 0.998) && livePrice < newShortChandelier) {
        activeStop = newShortChandelier;
        if (executeTrades) {
          withCryptoTransaction(db, () => {
            db.prepare("UPDATE paper_positions SET stop_loss_usd = ?, updated_at = ? WHERE asset_key = ?").run(
              newShortChandelier,
              now,
              pos.assetKey
            );
          });
          stopsRaised++;
          actionsTaken.push(`Trailing Stop SHORT ${pos.symbol} abaissé à ${newShortChandelier.toPrecision(5)} $.`);
        }
      } else {
        activeStop =
          currentStop > 0
            ? newShortChandelier < livePrice
              ? currentStop
              : Math.min(currentStop, newShortChandelier)
            : newShortChandelier;
      }
    }

    const stopHit = activeStop > 0 && (isShort ? livePrice >= activeStop : livePrice <= activeStop);
    const crashExit = !isShort && regime === "DEFENSIVE_CASH" && pos.unrealizedPnlPct < -2;
    const squeezeExit = isShort && regime !== "DEFENSIVE_CASH" && pos.unrealizedPnlPct < -1.5;

    if (executeTrades && (stopHit || crashExit || squeezeExit)) {
      try {
        const closeNotional = Math.max(10, pos.marketValueUsd * 1.15, atomicToFloat(pos.qtyAtomic) * livePrice * 1.1);
        const res = executePaperOrder(db, {
          clientRequestId: `AUTOPILOT_${isShort ? "COVER" : "SELL"}_${pos.symbol}_${Date.now()}`,
          assetKey: pos.assetKey,
          symbol: pos.symbol,
          side: isShort ? "COVER" : "SELL",
          orderType: "MARKET",
          notionalUsd: closeNotional,
          currentPriceUsd: livePrice,
          regime,
          riskProfile: "CONVEXITY",
          rationale: stopHit
            ? `[Pilote Auto] Chandelier Stop 4h ${pos.direction} touché (${activeStop.toPrecision(5)} $).`
            : squeezeExit
            ? `[Pilote Auto] Protection anti-short-squeeze (${pos.unrealizedPnlPct.toFixed(2)} %).`
            : `[Pilote Auto] Protection cash : BTC ${btcChg.toFixed(1)} % en 24h.`,
        });
        ordersExecuted++;
        actionsTaken.push(res.message);
      } catch (err) {
        actionsTaken.push(`Échec clôture ${pos.symbol} : ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Step B: Enter new confirmed 1h/4h breakouts if in Attack mode & slots open
  const projMid = getPaperPortfolioProjection(db);
  if (executeTrades && regime !== "DEFENSIVE_CASH" && projMid.positions.length < maxOpenPositions) {
    const openSlots = maxOpenPositions - projMid.positions.length;
    const heldNow = new Set(projMid.positions.map((p) => p.assetKey));
    const buySignals = signals
      .filter((s) => (s.action === "BUY_BREAKOUT" || (regime === "ATTACK_HIGH_DISPERSION" && s.action === "HOLD_STRONG" && s.explosiveScore >= 65)) && !heldNow.has(s.assetKey))
      .slice(0, openSlots);

    for (const sig of buySignals) {
      const liveProj = getPaperPortfolioProjection(db);
      const maxSlotBudget = Math.min(liveProj.cashUsd * 0.95, liveProj.totalEquityUsd * 0.35);
      // Size so risk to Chandelier Stop <= 3.2% of equity (Convexity small-capital profile)
      const riskFrac = Math.max(0.03, (sig.priceUsd - sig.chandelierStop4h) / sig.priceUsd);
      const riskSized = (liveProj.totalEquityUsd * 0.032) / riskFrac;
      const notional = Math.floor(Math.min(maxSlotBudget, riskSized) * 100) / 100;

      if (notional >= 12 && liveProj.cashUsd >= notional) {
        try {
          const res = executePaperOrder(db, {
            clientRequestId: `AUTOPILOT_BUY_${sig.symbol}_${Date.now()}`,
            assetKey: sig.assetKey,
            symbol: sig.symbol,
            side: "BUY",
            orderType: "MARKET",
            notionalUsd: notional,
            currentPriceUsd: sig.priceUsd,
            stopLossUsd: sig.chandelierStop4h,
            regime,
            riskProfile: "CONVEXITY",
            rationale: `[Pilote Auto] ${sig.reason}`,
          });
          ordersExecuted++;
          actionsTaken.push(res.message);
        } catch (err) {
          actionsTaken.push(`Achat ${sig.symbol} bloqué par sécurité : ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  if (actionsTaken.length === 0) {
    actionsTaken.push(
      regime === "DEFENSIVE_CASH"
        ? `Marché défensif (BTC ${btcChg.toFixed(1)} %/24h) : capital protégé en cash.`
        : `Scan 1h/4h terminé (dispersion ${dispersionPct.toFixed(1)} %) : aucun nouveau signal de cassure propre.`
    );
  }

  const finalProj = getPaperPortfolioProjection(db, { persistHwm: executeTrades });
  if (executeTrades) {
    recordLiveEquitySnapshot(db, finalProj, regime);

    withCryptoTransaction(db, () => {
      db.prepare(
        `INSERT INTO paper_autopilot_logs (run_at, action_summary, regime, dispersion_pct, orders_executed, equity_after_usd)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(now, actionsTaken.join(" | ").slice(0, 500), regime, Number(dispersionPct.toFixed(2)), ordersExecuted, finalProj.totalEquityUsd);
    });
  }

  return {
    runAt: now,
    regime,
    dispersionPct: Number(dispersionPct.toFixed(2)),
    btcChange24hPct: Number(btcChg.toFixed(2)),
    actionsTaken,
    ordersExecuted,
    stopsRaised,
    signals,
    portfolio: finalProj,
    tracker30d: compute30DayOperationalTracker(db, finalProj),
  };
}
