import type Database from "better-sqlite3";
import { withCryptoTransaction } from "./client";
import type { IntradayBreakoutSignal } from "../execution/binance-scanner";
import type { OrderBookMicro } from "../ai/brains/types";
import type { OkxOrderbookSnapshot } from "../execution/okx-orderbook-cost";

const TELEMETRY_DDL = `
CREATE TABLE IF NOT EXISTS crypto_market_telemetry (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  observed_at TEXT NOT NULL,
  symbol TEXT NOT NULL,
  price_usd REAL NOT NULL,
  chg_24h REAL NOT NULL,
  vol_24h_m REAL NOT NULL,
  rvol_1h REAL NOT NULL,
  rsi_15m REAL NOT NULL,
  atr_4h REAL NOT NULL,
  vwap_stretch REAL NOT NULL,
  tsmom_4h REAL NOT NULL,
  taker_flow REAL NOT NULL,
  chop_14 REAL NOT NULL,
  er_14 REAL NOT NULL,
  ob_imb REAL,
  spread_bps REAL,
  okx_spread_bps REAL,
  oi_4h REAL,
  funding_bps REAL,
  btc_24h REAL NOT NULL,
  fear_greed INTEGER NOT NULL,
  social_score REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mkt_telemetry_time ON crypto_market_telemetry(observed_at);
CREATE INDEX IF NOT EXISTS idx_mkt_telemetry_sym ON crypto_market_telemetry(symbol, observed_at);

CREATE TABLE IF NOT EXISTS crypto_telemetry_daily_rollup (
  day TEXT NOT NULL,
  symbol TEXT NOT NULL,
  samples INTEGER NOT NULL,
  open_usd REAL NOT NULL,
  high_usd REAL NOT NULL,
  low_usd REAL NOT NULL,
  close_usd REAL NOT NULL,
  avg_rvol REAL NOT NULL,
  avg_rsi REAL NOT NULL,
  avg_taker_flow REAL NOT NULL,
  avg_spread_bps REAL,
  avg_okx_spread_bps REAL,
  avg_funding_bps REAL,
  avg_fear_greed REAL NOT NULL,
  avg_social_score REAL NOT NULL,
  PRIMARY KEY (day, symbol)
);`;

export function ensureTelemetryTables(db: Database.Database): void {
  db.exec(TELEMETRY_DDL);
}

/**
 * Records ultra-compact numeric microstructure & regime telemetry (~60 bytes/row vs ~2,500 bytes JSON)
 * for EVERY deep-scanned crypto on every cycle. Builds a rich historical dataset for backtesting,
 * maker-fill calibration, and non-linear ML without bloating Aiven Postgres.
 */
export function recordCycleMarketTelemetry(params: {
  db: Database.Database;
  observedAt: string;
  signals: IntradayBreakoutSignal[];
  orderBooks: ReadonlyMap<string, OrderBookMicro>;
  okxOrderbooks?: ReadonlyMap<string, OkxOrderbookSnapshot | null>;
  btcChange24hPct: number;
  fearGreed: number;
  socialMoodScore: number;
}): number {
  const { db, observedAt, signals, orderBooks, okxOrderbooks, btcChange24hPct, fearGreed, socialMoodScore } = params;
  if (!signals.length) return 0;
  ensureTelemetryTables(db);

  const ins = db.prepare(`
    INSERT INTO crypto_market_telemetry (
      observed_at, symbol, price_usd, chg_24h, vol_24h_m, rvol_1h, rsi_15m, atr_4h,
      vwap_stretch, tsmom_4h, taker_flow, chop_14, er_14, ob_imb, spread_bps, okx_spread_bps,
      oi_4h, funding_bps, btc_24h, fear_greed, social_score
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  let inserted = 0;
  withCryptoTransaction(db, () => {
    for (const s of signals) {
      if (!Number.isFinite(s.priceUsd) || s.priceUsd <= 0) continue;
      const sym = s.symbol.toUpperCase();
      const ob = orderBooks.get(s.binanceSymbol);
      const okxBook = okxOrderbooks?.get(sym);
      let okxSpreadBps: number | null = null;
      if (okxBook?.bids?.length && okxBook?.asks?.length) {
        const bid = okxBook.bids[0].price;
        const ask = okxBook.asks[0].price;
        if (bid > 0 && ask >= bid) okxSpreadBps = Number((((ask - bid) / ((ask + bid) / 2)) * 10_000).toFixed(2));
      }
      ins.run(
        observedAt,
        sym,
        Number(s.priceUsd.toPrecision(7)),
        Number(s.change24hPct.toFixed(2)),
        Number((s.quoteVolume24hUsd / 1e6).toFixed(2)),
        Number(s.rvol1h.toFixed(2)),
        Number(s.rsi15m.toFixed(1)),
        Number(s.atr4hPct.toFixed(2)),
        Number((s.vwapStretchAtr ?? 0).toFixed(2)),
        Number((s.tsmomForecast4h ?? 0).toFixed(3)),
        Number((s.takerBuyPressure ?? 0).toFixed(3)),
        Number((s.choppiness14 ?? 50).toFixed(1)),
        Number((s.efficiencyRatio14 ?? 0.5).toFixed(3)),
        ob ? Number(ob.bidAskImbalance.toFixed(3)) : null,
        ob ? Number(ob.spreadBps.toFixed(2)) : null,
        okxSpreadBps,
        s.oiChange4hPct ?? null,
        null,
        Number(btcChange24hPct.toFixed(2)),
        Math.round(fearGreed),
        Number(socialMoodScore.toFixed(3))
      );
      inserted++;
    }
  });
  return inserted;
}
