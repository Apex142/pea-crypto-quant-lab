import { NextResponse } from "next/server";
import { DailyOhlcvBar, runNestedMultiYearValidation } from "@/lib/crypto/backtest/nested-validator";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const VALIDATION_UNIVERSE_30: Array<{ symbol: string; binance: string }> = [
  "BTC", "ETH", "SOL", "BNB", "AVAX", "ADA", "DOT", "ATOM", "NEAR", "SUI",
  "APT", "ICP", "HBAR", "VET", "ALGO", "LINK", "UNI", "AAVE", "INJ", "ARB",
  "OP", "FIL", "GRT", "RENDER", "FET", "TAO", "XRP", "LTC", "BCH", "DOGE",
].map((s) => ({ symbol: s, binance: `${s}USDT` }));

function parseClosedKlines(raw: Array<Array<string | number>>, nowMs = Date.now()): DailyOhlcvBar[] {
  return raw
    .filter((c) => Number(c[6]) <= nowMs)
    .map((c) => ({
      date: new Date(Number(c[0])).toISOString().slice(0, 10),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5]),
    }))
    .filter((b) => Number.isFinite(b.close) && b.close > 0);
}

async function fetchBinanceMultiYearHistory(binanceSymbol: string, nowMs: number): Promise<DailyOhlcvBar[]> {
  const res1 = await fetch(
    `https://data-api.binance.vision/api/v3/klines?symbol=${binanceSymbol}&interval=1d&limit=1000`,
    { signal: AbortSignal.timeout(10_000) }
  ).catch(() => null);
  if (!res1?.ok) return [];
  const raw1 = (await res1.json().catch(() => [])) as Array<Array<string | number>>;
  if (!raw1.length) return [];

  const oldestTs = Number(raw1[0][0]);
  const res0 = await fetch(
    `https://data-api.binance.vision/api/v3/klines?symbol=${binanceSymbol}&interval=1d&limit=1000&endTime=${oldestTs - 1}`,
    { signal: AbortSignal.timeout(10_000) }
  ).catch(() => null);
  const raw0 = res0?.ok ? ((await res0.json().catch(() => [])) as Array<Array<string | number>>) : [];
  return parseClosedKlines([...raw0, ...raw1], nowMs);
}

/**
 * GET /api/crypto/validate
 * Runs strictly causal multi-cycle validation (~55,000+ closed asset-days across 30 liquid Binance majors, 2021-2026)
 * with Codex Lagged Unscaled 14% Portfolio Volatility Targeting, 1x & 2x stressed costs, DSR, & Leave-Sector-Out.
 */
export async function GET() {
  try {
    const nowMs = Date.now();
    const series = new Map<string, DailyOhlcvBar[]>();
    for (let i = 0; i < VALIDATION_UNIVERSE_30.length; i += 10) {
      const batch = await Promise.all(
        VALIDATION_UNIVERSE_30.slice(i, i + 10).map(async (p) => [p.symbol, await fetchBinanceMultiYearHistory(p.binance, nowMs)] as const)
      );
      for (const [sym, bars] of batch) {
        if (bars.length >= 200) series.set(sym, bars);
      }
    }
    if (series.size < 2) {
      return NextResponse.json({ error: "Historique Binance indisponible pour validation multi-années." }, { status: 503 });
    }
    const report = runNestedMultiYearValidation(series);
    return NextResponse.json({ ok: true, report });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur validation multi-années" },
      { status: 500 }
    );
  }
}
