import { withCommittedCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import type Database from "better-sqlite3";
import { getPaperPortfolioProjection } from "@/lib/crypto/execution/paper-engine";
import { EXCHANGE_VENUES, getActiveExchangeVenue } from "@/lib/crypto/execution/exchange-venues";

export const dynamic = "force-dynamic";

function GETHandler(db: Database.Database) {
  try {
    const cfgRows = db.prepare("SELECT key, value FROM crypto_config").all() as Array<{ key: string; value: string }>;
    const config: Record<string, string> = {};
    for (const r of cfgRows) config[r.key] = r.value;

    const watchlist = db
      .prepare(
        `SELECT a.asset_key AS assetKey, a.symbol, a.name, a.coingecko_id AS coingeckoId,
                a.binance_symbol AS binanceSymbol, a.yahoo_symbol AS yahooSymbol,
                a.market_cap_rank AS marketCapRank, a.last_price_usd AS lastPriceUsd,
                a.price_change_24h_pct AS priceChange24hPct, a.volume_24h_usd AS volume24hUsd,
                (SELECT COUNT(*) FROM crypto_bars b WHERE b.asset_key = a.asset_key AND b.interval = '1d') AS barsCount
         FROM crypto_watchlist w
         JOIN crypto_assets a ON a.asset_key = w.asset_key
         ORDER BY w.sort_rank ASC, a.symbol ASC`
      )
      .all();

    const macroRows = db
      .prepare(
        `SELECT series_id AS seriesId, observed_at AS observedAt, value, unit, source
         FROM crypto_macro_snapshots m
         WHERE observed_at = (SELECT MAX(observed_at) FROM crypto_macro_snapshots m2 WHERE m2.series_id = m.series_id)
         ORDER BY series_id`
      )
      .all();

    const quality = db.prepare("SELECT * FROM crypto_data_quality ORDER BY source").all();
    const news = db
      .prepare(
        `SELECT id, url, title, source, source_tier AS tier, published_at AS publishedAt, available_at AS availableAt,
                summary, related_symbols AS relatedSymbols, classification, sentiment_score AS sentimentScore
         FROM crypto_news_items ORDER BY published_at DESC, id DESC LIMIT 80`
      )
      .all();
    const orders = db.prepare("SELECT * FROM paper_orders ORDER BY id DESC LIMIT 50").all();
    const latestAi = db
      .prepare("SELECT id, asset_key, model_name, output_json, abstain, created_at FROM crypto_ai_runs ORDER BY id DESC LIMIT 1")
      .get() as { output_json?: string; [k: string]: unknown } | undefined;

    return NextResponse.json({
      mode: "SIMULATION_ONLY",
      exchangeVenue: getActiveExchangeVenue(db),
      availableVenues: Object.values(EXCHANGE_VENUES),
      config,
      watchlist,
      macro: macroRows,
      quality,
      news,
      paper: getPaperPortfolioProjection(db),
      orders,
      latestAi: latestAi ? { ...latestAi, parsed: latestAi.output_json ? JSON.parse(latestAi.output_json) : null } : null,
    });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erreur état crypto" }, { status: 500 });
  }
}

export const GET = withCommittedCryptoRoute(GETHandler);
