import { withCryptoRoute } from "@/lib/crypto/db/state-session";
import { NextResponse } from "next/server";
import { getCryptoDb } from "@/lib/crypto/db/client";
import { CryptoSector, DEFAULT_CRYPTO_WATCHLIST } from "@/lib/crypto/db/schema";
import { getCryptoBars } from "@/lib/crypto/providers/market";
import { MultiAssetInput, runAlphaMaxPortfolioBacktest } from "@/lib/crypto/backtest/alpha-max-engine";

export const dynamic = "force-dynamic";

const SECTOR_MAP = new Map<string, CryptoSector>(
  DEFAULT_CRYPTO_WATCHLIST.map((w) => [w.symbol.toUpperCase(), w.sector])
);

async function GETHandler(req: Request) {
  try {
    const url = new URL(req.url);
    const initialCapital = Number(url.searchParams.get("capital") ?? 100);
    const targetCapital = Number(url.searchParams.get("target") ?? 8000);
    const topK = Number(url.searchParams.get("topK") ?? 3);
    const years = Number(url.searchParams.get("years") ?? 2);
    const seed = Number(url.searchParams.get("seed") ?? 20261211);

    const db = getCryptoDb();
    const rows = db
      .prepare(
        `SELECT a.asset_key, a.symbol, a.name,
                (SELECT d.funding_rate FROM crypto_derivatives d WHERE d.asset_key = a.asset_key ORDER BY d.observed_at DESC LIMIT 1) AS funding_rate
         FROM crypto_watchlist w
         JOIN crypto_assets a ON a.asset_key = w.asset_key
         ORDER BY w.sort_rank ASC`
      )
      .all() as Array<{ asset_key: string; symbol: string; name: string; funding_rate: number | null }>;

    const assets: MultiAssetInput[] = rows.map((r) => ({
      assetKey: r.asset_key,
      symbol: r.symbol,
      name: r.name,
      sector: SECTOR_MAP.get(r.symbol.toUpperCase()) ?? "OTHER",
      bars: getCryptoBars(db, r.asset_key, "1d", 1000),
      latestFundingRate: r.funding_rate,
    }));

    const report = runAlphaMaxPortfolioBacktest({
      assets,
      initialCapital: Number.isFinite(initialCapital) ? initialCapital : 100,
      targetCapital: Number.isFinite(targetCapital) ? targetCapital : 8000,
      topK: Number.isFinite(topK) ? topK : 3,
      bootstrapYears: Number.isFinite(years) ? Math.max(1, Math.min(5, years)) : 2,
      seed: Number.isFinite(seed) ? Math.floor(seed) : 20261211,
    });

    return NextResponse.json({
      ...report,
      portfolios: report.portfolios.map((p) => ({
        ...p,
        equityCurve: p.equityCurve.filter((_, i, arr) => i % 3 === 0 || i === arr.length - 1),
      })),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur moteur Alpha-Max" },
      { status: 422 }
    );
  }
}

export const GET = withCryptoRoute(GETHandler, false);
