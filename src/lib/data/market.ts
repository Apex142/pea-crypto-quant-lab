import Database from "better-sqlite3";
import { withImmediateTransaction } from "../db/client";
import { DailyBar } from "../strategy/backtest";

export interface OHLCVBar {
  date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  currency: string;
  source: string;
}

export interface TrackedTicker {
  ticker: string;
  isin: string;
  name: string;
  currency: string;
  category: "PEA_CORE" | "PEA_LEVERAGED" | "PEA_ROTATION" | "INDEX" | "CANARY" | "MACRO_FX";
}

export const TRACKED_TICKERS: TrackedTicker[] = [
  // PEA Core & US
  { ticker: "WPEA.PA", isin: "IE0002XZSHO1", name: "iShares MSCI World Swap PEA", currency: "EUR", category: "PEA_CORE" },
  { ticker: "DCAM.PA", isin: "FR001400U5Q4", name: "Amundi PEA Monde (MSCI World)", currency: "EUR", category: "PEA_CORE" },
  { ticker: "CW8.PA", isin: "LU1681043599", name: "Amundi MSCI World PEA (Ref)", currency: "EUR", category: "PEA_CORE" },
  { ticker: "ESE.PA", isin: "FR0011550185", name: "BNP S&P 500 PEA EUR", currency: "EUR", category: "PEA_CORE" },
  { ticker: "PSP5.PA", isin: "FR0011871128", name: "Amundi PEA S&P 500", currency: "EUR", category: "PEA_CORE" },
  { ticker: "PUST.PA", isin: "FR0011871110", name: "Amundi PEA Nasdaq-100", currency: "EUR", category: "PEA_CORE" },
  { ticker: "ESEH.PA", isin: "FR0013041530", name: "BNP S&P 500 EUR Hedged", currency: "EUR", category: "PEA_CORE" },

  // PEA Leveraged x2
  { ticker: "CL2.PA", isin: "FR0010755611", name: "Amundi MSCI USA Daily 2x", currency: "EUR", category: "PEA_LEVERAGED" },
  { ticker: "LQQ.PA", isin: "FR0010342592", name: "Amundi Nasdaq-100 Daily 2x (Shadow)", currency: "EUR", category: "PEA_LEVERAGED" },
  { ticker: "LVC.PA", isin: "FR0010592014", name: "Amundi CAC 40 Daily 2x (Shadow)", currency: "EUR", category: "PEA_LEVERAGED" },

  // PEA Geographic Rotation (Dual Momentum / RRG)
  { ticker: "ETZ.PA", isin: "FR0011550193", name: "BNP STOXX Europe 600 PEA", currency: "EUR", category: "PEA_ROTATION" },
  { ticker: "PAEEM.PA", isin: "FR0013412020", name: "Amundi PEA Marchés Émergents", currency: "EUR", category: "PEA_ROTATION" },
  { ticker: "TPXE.PA", isin: "LU1681038243", name: "Amundi Japan Topix UCITS ETF", currency: "EUR", category: "PEA_ROTATION" },
  { ticker: "PINR.PA", isin: "FR0011869320", name: "Amundi PEA Inde (MSCI India)", currency: "EUR", category: "PEA_ROTATION" },
  { ticker: "CAC.PA", isin: "FR0007052782", name: "Amundi CAC 40 UCITS ETF", currency: "EUR", category: "PEA_ROTATION" },

  // Global Indices
  { ticker: "^GSPC", isin: "INDEX_SP500", name: "S&P 500 Index", currency: "USD", category: "INDEX" },
  { ticker: "^NDX", isin: "INDEX_NDX", name: "Nasdaq-100 Index", currency: "USD", category: "INDEX" },
  { ticker: "^FCHI", isin: "INDEX_CAC40", name: "CAC 40 Index", currency: "EUR", category: "INDEX" },
  { ticker: "^STOXX50E", isin: "INDEX_SX5E", name: "Euro Stoxx 50", currency: "EUR", category: "INDEX" },
  { ticker: "^GDAXI", isin: "INDEX_DAX", name: "DAX 40", currency: "EUR", category: "INDEX" },
  { ticker: "^N225", isin: "INDEX_NIKKEI", name: "Nikkei 225", currency: "JPY", category: "INDEX" },

  // Smart Money Canaries & Breadth
  { ticker: "^VIX", isin: "INDEX_VIX", name: "CBOE VIX 30D", currency: "USD", category: "CANARY" },
  { ticker: "^VIX3M", isin: "INDEX_VIX3M", name: "CBOE VIX 3M", currency: "USD", category: "CANARY" },
  { ticker: "^SKEW", isin: "INDEX_SKEW", name: "CBOE SKEW (Tail Risk)", currency: "USD", category: "CANARY" },
  { ticker: "HYG", isin: "US_HYG", name: "High Yield Credit (HYG)", currency: "USD", category: "CANARY" },
  { ticker: "IEF", isin: "US_IEF", name: "US 7-10Y Treasuries (IEF)", currency: "USD", category: "CANARY" },
  { ticker: "TLT", isin: "US_TLT", name: "US 20+Y Treasuries (TLT)", currency: "USD", category: "CANARY" },
  { ticker: "RSP", isin: "US_RSP", name: "S&P 500 Equal Weight (Breadth)", currency: "USD", category: "CANARY" },
  { ticker: "SPY", isin: "US_SPY", name: "S&P 500 Cap Weight (SPY)", currency: "USD", category: "CANARY" },
  { ticker: "IWM", isin: "US_IWM", name: "Russell 2000 Small Caps", currency: "USD", category: "CANARY" },
  { ticker: "XLY", isin: "US_XLY", name: "Consumer Discretionary (Risk-On)", currency: "USD", category: "CANARY" },
  { ticker: "XLP", isin: "US_XLP", name: "Consumer Staples (Risk-Off)", currency: "USD", category: "CANARY" },
  { ticker: "SOXX", isin: "US_SOXX", name: "Semiconductors (Cycle Leader)", currency: "USD", category: "CANARY" },

  // Macro Rates, FX & Commodities
  { ticker: "^TNX", isin: "RATE_US10Y", name: "US 10Y Treasury Yield", currency: "USD", category: "MACRO_FX" },
  { ticker: "^IRX", isin: "RATE_US3M", name: "US 13W T-Bill Yield", currency: "USD", category: "MACRO_FX" },
  { ticker: "DX-Y.NYB", isin: "FX_DXY", name: "US Dollar Index (DXY)", currency: "USD", category: "MACRO_FX" },
  { ticker: "EURUSD=X", isin: "FX_EURUSD", name: "EUR / USD", currency: "USD", category: "MACRO_FX" },
  { ticker: "JPY=X", isin: "FX_USDJPY", name: "USD / JPY (Carry Trade)", currency: "JPY", category: "MACRO_FX" },
  { ticker: "GC=F", isin: "CMD_GOLD", name: "Or (Gold Futures)", currency: "USD", category: "MACRO_FX" },
  { ticker: "HG=F", isin: "CMD_COPPER", name: "Cuivre (Dr. Copper)", currency: "USD", category: "MACRO_FX" },
  { ticker: "CL=F", isin: "CMD_WTI", name: "Pétrole WTI", currency: "USD", category: "MACRO_FX" },
  { ticker: "BTC-USD", isin: "CRYPTO_BTC", name: "Bitcoin (Proxy Liquidité)", currency: "USD", category: "MACRO_FX" },
];

async function fetchYahooChartUrl(ticker: string, url: string): Promise<OHLCVBar[]> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15000),
  });

  if (!res.ok) {
    throw new Error(`Yahoo HTTP ${res.status} pour ${ticker}`);
  }

  const json = (await res.json()) as {
    chart?: {
      result?: Array<{
        meta?: { currency?: string };
        timestamp?: number[];
        indicators?: {
          quote?: Array<{
            open?: Array<number | null>;
            high?: Array<number | null>;
            low?: Array<number | null>;
            close?: Array<number | null>;
            volume?: Array<number | null>;
          }>;
          adjclose?: Array<{
            adjclose?: Array<number | null>;
          }>;
        };
      }>;
    };
  };

  const result = json.chart?.result?.[0];
  if (!result?.timestamp?.length || !result.indicators?.quote?.[0]) {
    return [];
  }

  const currency = result.meta?.currency ?? "EUR";
  const q = result.indicators.quote[0];
  const adj = result.indicators.adjclose?.[0]?.adjclose;
  const bars: OHLCVBar[] = [];

  for (let i = 0; i < result.timestamp.length; i++) {
    const rawClose = q.close?.[i];
    const adjClose = adj?.[i];
    const close = adjClose != null && Number.isFinite(adjClose) && adjClose > 0 ? adjClose : rawClose;
    if (close == null || !Number.isFinite(close) || close <= 0) continue;
    const scale = rawClose && rawClose > 0 ? close / rawClose : 1;
    const d = new Date(result.timestamp[i] * 1000).toISOString().slice(0, 10);
    bars.push({
      date: d,
      open: (q.open?.[i] ?? rawClose ?? close) * scale,
      high: (q.high?.[i] ?? rawClose ?? close) * scale,
      low: (q.low?.[i] ?? rawClose ?? close) * scale,
      close,
      volume: q.volume?.[i] ?? 0,
      currency,
      source: "yahoo_v8_adj",
    });
  }

  // Sanitize any unadjusted Yahoo ETF split jumps (>3.3x or <0.30x in a single day)
  if (!ticker.startsWith("^") && bars.length > 2) {
    for (let i = bars.length - 1; i >= 1; i--) {
      const ratio = bars[i].close / bars[i - 1].close;
      if (ratio < 0.3 || ratio > 3.3) {
        for (let k = 0; k < i; k++) {
          bars[k].open *= ratio;
          bars[k].high *= ratio;
          bars[k].low *= ratio;
          bars[k].close *= ratio;
        }
      }
    }
  }

  return bars;
}

/**
 * Fetches daily OHLCV from Yahoo Finance public chart endpoint (100% free, no API key).
 */
export async function fetchYahooDaily(ticker: string, range: string = "2y"): Promise<OHLCVBar[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
    ticker
  )}?interval=1d&range=${encodeURIComponent(range)}&events=history`;
  return fetchYahooChartUrl(ticker, url);
}

/**
 * Fetches TRUE daily bars (1d) over long multi-year spans using period1/period2
 * (avoids Yahoo's range=max silent downgrade to monthly bars).
 */
export async function fetchYahooFullDailyHistory(ticker: string): Promise<OHLCVBar[]> {
  const nowSec = Math.floor(Date.now() / 1000);
  const p2009 = Math.floor(Date.UTC(2009, 0, 1) / 1000);
  const p2018 = Math.floor(Date.UTC(2018, 0, 1) / 1000);
  const part1 = await fetchYahooChartUrl(
    ticker,
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      ticker
    )}?interval=1d&period1=${p2009}&period2=${p2018}&events=history`
  ).catch(() => [] as OHLCVBar[]);
  const part2 = await fetchYahooChartUrl(
    ticker,
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(
      ticker
    )}?interval=1d&period1=${p2018}&period2=${nowSec}&events=history`
  ).catch(() => [] as OHLCVBar[]);

  const byDate = new Map<string, OHLCVBar>();
  for (const b of [...part1, ...part2]) {
    byDate.set(b.date, b);
  }
  const merged = Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
  // Re-run split sanitizer across the stitched boundary
  if (!ticker.startsWith("^") && merged.length > 2) {
    for (let i = merged.length - 1; i >= 1; i--) {
      const ratio = merged[i].close / merged[i - 1].close;
      if (ratio < 0.3 || ratio > 3.3) {
        for (let k = 0; k < i; k++) {
          merged[k].open *= ratio;
          merged[k].high *= ratio;
          merged[k].low *= ratio;
          merged[k].close *= ratio;
        }
      }
    }
  }
  return merged;
}

export function upsertPriceHistory(db: Database.Database, ticker: string, bars: OHLCVBar[]): number {
  if (!bars.length) return 0;
  const stmt = db.prepare(
    `INSERT INTO price_history (ticker, date, open, high, low, close, volume, currency, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(ticker, date) DO UPDATE SET
       open = excluded.open,
       high = excluded.high,
       low = excluded.low,
       close = excluded.close,
       volume = excluded.volume,
       source = excluded.source`
  );

  withImmediateTransaction(db, () => {
    for (const b of bars) {
      stmt.run(ticker, b.date, b.open, b.high, b.low, b.close, b.volume, b.currency, b.source);
    }
  });
  return bars.length;
}

/**
 * Syncs all 42 tickers in controlled batches (avoids Yahoo rate-limiting while staying fast).
 */
export async function syncAllMarketData(
  db: Database.Database,
  range: string = "2y"
): Promise<{ synced: string[]; failed: Array<{ ticker: string; error: string }>; totalBars: number }> {
  const synced: string[] = [];
  const failed: Array<{ ticker: string; error: string }> = [];
  let totalBars = 0;

  const batchSize = 8;
  for (let i = 0; i < TRACKED_TICKERS.length; i += batchSize) {
    const batch = TRACKED_TICKERS.slice(i, i + batchSize);
    await Promise.all(
      batch.map(async (t) => {
        try {
          const bars = await fetchYahooDaily(t.ticker, range);
          if (bars.length > 0) {
            totalBars += upsertPriceHistory(db, t.ticker, bars);
            synced.push(t.ticker);
          } else {
            failed.push({ ticker: t.ticker, error: "Aucune barre reçue" });
          }
        } catch (err) {
          failed.push({ ticker: t.ticker, error: err instanceof Error ? err.message : String(err) });
        }
      })
    );
  }

  // Derive US Yield Curve (10Y - 3M) directly into macro_series (100% free, no FRED key needed!)
  const tnx = getLatestPrice(db, "^TNX");
  const irx = getLatestPrice(db, "^IRX");
  if (tnx && irx) {
    const today = new Date().toISOString().slice(0, 10);
    const spread10y3m = Number((tnx.close - irx.close).toFixed(3));
    withImmediateTransaction(db, () => {
      const stmt = db.prepare(
        `INSERT OR REPLACE INTO macro_series (series_id, obs_date, vintage_date, value, source)
         VALUES (?, ?, ?, ?, 'YAHOO_RATES')`
      );
      stmt.run("US_10Y_YIELD", tnx.date, today, Number(tnx.close.toFixed(3)));
      stmt.run("US_3M_TBILL", irx.date, today, Number(irx.close.toFixed(3)));
      stmt.run("US_CURVE_10Y_3M", tnx.date, today, spread10y3m);
    });
  }

  return { synced, failed, totalBars };
}

export function getPriceSeries(db: Database.Database, ticker: string, limit = 600): OHLCVBar[] {
  const rows = db
    .prepare(
      `SELECT date, open, high, low, close, volume, currency, source
       FROM price_history
       WHERE ticker = ?
       ORDER BY date DESC
       LIMIT ?`
    )
    .all(ticker, limit) as OHLCVBar[];
  return rows.reverse();
}

export function getLatestPrice(db: Database.Database, ticker: string): { date: string; close: number } | null {
  const row = db
    .prepare(`SELECT date, close FROM price_history WHERE ticker = ? ORDER BY date DESC LIMIT 1`)
    .get(ticker) as { date: string; close: number } | undefined;
  return row ?? null;
}

/**
 * Builds aligned DailyBar array from SQLite (using real CL2/LQQ/CW8/WPEA/ESE series,
 * fetching max history if needed) for Phase 0 causal backtesting.
 */
export async function loadAlignedBacktestBars(db: Database.Database): Promise<{
  bars: DailyBar[];
  sourceNote: string;
  isSyntheticFallback: boolean;
}> {
  const longTickers = ["CL2.PA", "LQQ.PA", "CW8.PA", "ESE.PA", "WPEA.PA"];
  const cl2Count = (
    db.prepare("SELECT COUNT(*) AS c FROM price_history WHERE ticker = 'CL2.PA'").get() as { c: number }
  ).c;

  if (cl2Count < 2500) {
    await Promise.all(
      longTickers.map(async (t) => {
        try {
          const bars = await fetchYahooFullDailyHistory(t);
          if (bars.length > 0) {
            const stmt = db.prepare(
              `INSERT INTO price_history (ticker, date, open, high, low, close, volume, currency, source)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT(ticker, date) DO UPDATE SET
                 open = excluded.open,
                 high = excluded.high,
                 low = excluded.low,
                 close = excluded.close,
                 volume = excluded.volume,
                 source = excluded.source`
            );
            withImmediateTransaction(db, () => {
              db.prepare("DELETE FROM price_history WHERE ticker = ?").run(t);
              for (const b of bars) {
                stmt.run(t, b.date, b.open, b.high, b.low, b.close, b.volume, b.currency, b.source);
              }
            });
          }
        } catch {
          // Will fallback below if offline
        }
      })
    );
  }

  const cl2Rows = getPriceSeries(db, "CL2.PA", 10000);
  const lqqRows = getPriceSeries(db, "LQQ.PA", 10000);
  const cw8Rows = getPriceSeries(db, "CW8.PA", 10000);
  const wpeaRows = getPriceSeries(db, "WPEA.PA", 10000);
  const eseRows = getPriceSeries(db, "ESE.PA", 10000);

  const lqqMap = new Map(lqqRows.map((r) => [r.date, r.close]));
  const cw8Map = new Map(cw8Rows.map((r) => [r.date, r.close]));
  const wpeaMap = new Map(wpeaRows.map((r) => [r.date, r.close]));
  const eseMap = new Map(eseRows.map((r) => [r.date, r.close]));

  let cw8ToWpeaScale = 1;
  if (wpeaRows.length > 0) {
    const firstWpea = wpeaRows[0];
    const cw8AtOverlap = cw8Map.get(firstWpea.date);
    if (cw8AtOverlap && cw8AtOverlap > 0) {
      cw8ToWpeaScale = firstWpea.close / cw8AtOverlap;
    }
  }

  const bars: DailyBar[] = [];
  for (const r of cl2Rows) {
    const wpeaReal = wpeaMap.get(r.date);
    const cw8Val = cw8Map.get(r.date);
    const wpeaClose = wpeaReal ?? (cw8Val ? cw8Val * cw8ToWpeaScale : null);
    const lqqClose = lqqMap.get(r.date);
    const signalClose = eseMap.get(r.date) ?? (cw8Val ? cw8Val : null);

    if (wpeaClose && lqqClose && signalClose) {
      bars.push({
        date: r.date,
        wpeaClose,
        cl2Close: r.close,
        lqqClose,
        signalClose,
        estrAnnualRate: 0.025,
      });
    }
  }

  if (bars.length >= 250) {
    return {
      bars,
      sourceNote: `Données réelles Euronext Paris (${bars[0].date} → ${bars[bars.length - 1].date}, ${bars.length} séances ; WPEA pré-2024 réconcilié sur CW8).`,
      isSyntheticFallback: false,
    };
  }

  const fallback: DailyBar[] = [];
  let sig = 100;
  let wpea = 3.0;
  let cl2 = 5.0;
  let lqq = 150.0;
  const start = new Date("2010-01-04");
  for (let i = 0; i < 3800; i++) {
    const d = new Date(start.getTime() + i * 86400000);
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    const cyc = Math.sin(i / 180) * 0.0005;
    const shock = i > 2600 && i < 2635 ? -0.011 : i > 3050 && i < 3250 ? -0.0018 : 0.00045;
    const noise = Math.sin(i * 12.9898) * 0.009;
    const r = shock + cyc + noise;
    sig *= 1 + r;
    wpea *= 1 + r * 0.85;
    cl2 *= 1 + 2 * r - 0.00012;
    lqq *= 1 + 2.25 * r - 0.00018;
    fallback.push({
      date: d.toISOString().slice(0, 10),
      wpeaClose: Math.max(0.5, wpea),
      cl2Close: Math.max(0.5, cl2),
      lqqClose: Math.max(1, lqq),
      signalClose: Math.max(10, sig),
      estrAnnualRate: 0.025,
    });
  }

  return {
    bars: fallback,
    sourceNote: "Jeu de données synthétique hors-ligne (synchronisez le marché pour utiliser l'historique réel Euronext).",
    isSyntheticFallback: true,
  };
}
