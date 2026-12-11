import Database from "better-sqlite3";
import { getCryptoBars } from "./providers/market";
import {
  computeCryptoScienceSnapshot,
  CryptoScienceSnapshot,
  MonteCarloReport,
  NewsShockInput,
  runCryptoMonteCarlo,
} from "./quant/science-engine";
import { PointInTimeNewsSignal, runCryptoWalkForwardArena, WalkForwardArenaReport } from "./backtest/walk-forward";

export const BTC_KEY = "coingecko:bitcoin:native:-";
export const SP500_KEY = "benchmark:sp500:index:-";

export interface CryptoAssetRow {
  asset_key: string;
  symbol: string;
  name: string;
  coingecko_id: string | null;
  binance_symbol: string | null;
  yahoo_symbol: string | null;
  last_price_usd: number | null;
}

export function getAssetRow(db: Database.Database, assetKey: string): CryptoAssetRow | null {
  return (
    (db.prepare("SELECT * FROM crypto_assets WHERE asset_key = ?").get(assetKey) as CryptoAssetRow | undefined) ?? null
  );
}

export function buildScienceSnapshot(db: Database.Database, assetKey: string): CryptoScienceSnapshot | null {
  const asset = getAssetRow(db, assetKey);
  if (!asset) return null;
  const bars = getCryptoBars(db, assetKey, "1d", 1000);
  if (bars.length < 40) return null;
  return computeCryptoScienceSnapshot({
    assetKey,
    symbol: asset.symbol,
    bars,
    btcBars: assetKey === BTC_KEY ? undefined : getCryptoBars(db, BTC_KEY, "1d", 1000),
    sp500Bars: getCryptoBars(db, SP500_KEY, "1d", 1000),
  });
}

/**
 * Point-in-time news signals: aggregated per available_at day, only items classified by the committee.
 * A signal dated D is only usable by the arena from bar D (signal at close D → execution D+1).
 */
export function loadPointInTimeNews(db: Database.Database, symbol: string): PointInTimeNewsSignal[] {
  const rows = db
    .prepare(
      `SELECT substr(available_at, 1, 10) AS d, sentiment_score AS s, classification AS c
       FROM crypto_news_items
       WHERE sentiment_score IS NOT NULL
         AND (related_symbols = '' OR (',' || related_symbols || ',') LIKE ?)`
    )
    .all(`%,${symbol.toUpperCase()},%`) as Array<{ d: string; s: number; c: string }>;
  const byDay = new Map<string, { sum: number; n: number; shock: boolean }>();
  for (const r of rows) {
    const cur = byDay.get(r.d) ?? { sum: 0, n: 0, shock: false };
    cur.sum += r.s;
    cur.n++;
    if (r.c === "CHOC_STRUCTUREL" && r.s < 0) cur.shock = true;
    byDay.set(r.d, cur);
  }
  return Array.from(byDay.entries()).map(([d, v]) => ({
    availableDate: d,
    sentimentScore: Math.max(-1, Math.min(1, v.sum / v.n)),
    isStructuralShock: v.shock,
  }));
}

export function getLatestShockForAsset(db: Database.Database, assetKey: string): {
  shock: NewsShockInput;
  runAt: string | null;
  abstain: boolean;
} {
  const row = db
    .prepare("SELECT output_json, created_at, abstain FROM crypto_ai_runs WHERE asset_key = ? ORDER BY id DESC LIMIT 1")
    .get(assetKey) as { output_json: string; created_at: string; abstain: number } | undefined;
  if (!row) {
    return { shock: { direction: "NEUTRAL", magnitude0To1: 0, confidence0To1: 0, ttlHours: 72 }, runAt: null, abstain: true };
  }
  try {
    const parsed = JSON.parse(row.output_json) as { shock: NewsShockInput };
    // Expire stale shocks beyond their TTL
    const ageHours = (Date.now() - new Date(row.created_at).getTime()) / 3_600_000;
    if (ageHours > parsed.shock.ttlHours) {
      return { shock: { direction: "NEUTRAL", magnitude0To1: 0, confidence0To1: 0, ttlHours: 72 }, runAt: row.created_at, abstain: true };
    }
    return { shock: parsed.shock, runAt: row.created_at, abstain: row.abstain === 1 };
  } catch {
    return { shock: { direction: "NEUTRAL", magnitude0To1: 0, confidence0To1: 0, ttlHours: 72 }, runAt: row.created_at, abstain: true };
  }
}

export interface FullCryptoAnalysis {
  snapshot: CryptoScienceSnapshot;
  monteCarlo: MonteCarloReport;
  monteCarloNoNews: MonteCarloReport;
  arena: WalkForwardArenaReport;
  shockSource: { runAt: string | null; abstain: boolean };
  derivatives: { fundingRate: number | null; openInterestUsd: number | null; observedAt: string | null } | null;
}

export function runFullCryptoAnalysis(
  db: Database.Database,
  params: { assetKey: string; horizonDays?: number; paths?: number; seed?: number; capitalUsd?: number }
): FullCryptoAnalysis | null {
  const snapshot = buildScienceSnapshot(db, params.assetKey);
  if (!snapshot) return null;
  const bars = getCryptoBars(db, params.assetKey, "1d", 1000);
  const latest = getLatestShockForAsset(db, params.assetKey);
  const seed = params.seed ?? 20261211;

  const monteCarlo = runCryptoMonteCarlo({
    snapshot,
    horizonDays: params.horizonDays ?? 30,
    paths: params.paths ?? 600,
    seed,
    newsShock: latest.shock,
  });
  const monteCarloNoNews = runCryptoMonteCarlo({
    snapshot,
    horizonDays: params.horizonDays ?? 30,
    paths: params.paths ?? 600,
    seed,
  });
  const arena = runCryptoWalkForwardArena({
    assetKey: params.assetKey,
    symbol: snapshot.symbol,
    bars,
    initialCapitalUsd: params.capitalUsd ?? 10_000,
    pointInTimeNews: loadPointInTimeNews(db, snapshot.symbol),
  });

  const der = db
    .prepare(
      "SELECT funding_rate, open_interest_usd, observed_at FROM crypto_derivatives WHERE asset_key = ? ORDER BY observed_at DESC LIMIT 1"
    )
    .get(params.assetKey) as { funding_rate: number | null; open_interest_usd: number | null; observed_at: string } | undefined;

  return {
    snapshot,
    monteCarlo,
    monteCarloNoNews,
    arena,
    shockSource: { runAt: latest.runAt, abstain: latest.abstain },
    derivatives: der
      ? { fundingRate: der.funding_rate, openInterestUsd: der.open_interest_usd, observedAt: der.observed_at }
      : null,
  };
}
