import { NextResponse } from "next/server";
import { DailyOhlcvBar, runNestedMultiYearValidation } from "@/lib/crypto/backtest/nested-validator";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const VALIDATION_PAIRS: Array<{ symbol: string; binance: string }> = [
  { symbol: "BTC", binance: "BTCUSDT" },
  { symbol: "ETH", binance: "ETHUSDT" },
  { symbol: "SOL", binance: "SOLUSDT" },
  { symbol: "BNB", binance: "BNBUSDT" },
  { symbol: "AVAX", binance: "AVAXUSDT" },
  { symbol: "LINK", binance: "LINKUSDT" },
];

function parseKlines(raw: Array<Array<string | number>>, nowMs = Date.now()): DailyOhlcvBar[] {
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

async function fetchBinanceMultiYearHistory(binanceSymbol: string): Promise<DailyOhlcvBar[]> {
  const res1 = await fetch(
    `https://data-api.binance.vision/api/v3/klines?symbol=${binanceSymbol}&interval=1d&limit=1000`,
    { signal: AbortSignal.timeout(10_000) }
  );
  if (!res1.ok) return [];
  const raw1 = (await res1.json()) as Array<Array<string | number>>;
  if (!raw1.length) return [];

  const oldestTs = Number(raw1[0][0]);
  const res0 = await fetch(
    `https://data-api.binance.vision/api/v3/klines?symbol=${binanceSymbol}&interval=1d&limit=1000&endTime=${oldestTs - 1}`,
    { signal: AbortSignal.timeout(10_000) }
  ).catch(() => null);
  const raw0 = res0?.ok ? ((await res0.json().catch(() => [])) as Array<Array<string | number>>) : [];
  return parseKlines([...raw0, ...raw1]);
}

/**
 * GET /api/crypto/validate
 * Runs strictly causal multi-cycle validation (~5.5 years / 2,000 real Binance daily bars across 6 liquid majors)
 * under 1x realistic costs AND 2x stressed costs + Leave-One-Coin-Out stability + Bailey-Lopez de Prado DSR.
 */
export async function GET() {
  try {
    const entries = await Promise.all(
      VALIDATION_PAIRS.map(async (p) => [p.symbol, await fetchBinanceMultiYearHistory(p.binance)] as const)
    );
    const series = new Map<string, DailyOhlcvBar[]>();
    for (const [sym, bars] of entries) {
      if (bars.length >= 200) series.set(sym, bars);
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
