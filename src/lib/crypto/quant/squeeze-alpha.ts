/**
 * Institutional Squeeze & Idiosyncratic Alpha Engine (<= 140 lines):
 * 1) Fetches live Binance Futures Open Interest 4h delta (ΔOI) & live Funding Rate (100% free, 0 API key)
 * 2) Detects SHORT_SQUEEZE_FUEL (rising price + rising OI + neutral/negative funding -> explosive upside)
 *    vs LONG_CROWD_TRAP (overheated funding + crowded OI -> fake breakout risk)
 *    vs CAPITULATION_FLUSH (steep OI flush + negative funding -> washed-out base)
 * 3) Computes beta-adjusted Idiosyncratic Alpha vs BTC: (ret_coin - beta * ret_btc) / sigma_4h
 */

export type SqueezeState = "SHORT_SQUEEZE_FUEL" | "LONG_CROWD_TRAP" | "CAPITULATION_FLUSH" | "NEUTRAL";

export interface SqueezeAlphaMetrics {
  binanceSymbol: string;
  oiChange4hPct: number | null;
  fundingPct: number | null;
  squeezeState: SqueezeState;
  squeezeLongBonus: number;
  squeezeShortBonus: number;
}

export function classifySqueezeSignal(params: {
  priceChg24hPct: number;
  oiChange4hPct: number | null;
  fundingPct: number | null;
}): { squeezeState: SqueezeState; squeezeLongBonus: number; squeezeShortBonus: number } {
  const { priceChg24hPct, oiChange4hPct, fundingPct } = params;
  if (oiChange4hPct === null || fundingPct === null || !Number.isFinite(oiChange4hPct) || !Number.isFinite(fundingPct)) {
    return { squeezeState: "NEUTRAL", squeezeLongBonus: 0, squeezeShortBonus: 0 };
  }
  const oi = oiChange4hPct;
  const f = fundingPct;

  // 1) Short Squeeze Fuel: price rising + fresh OI entering + funding neutral/negative (shorts trapped!)
  if (priceChg24hPct >= 0.5 && oi >= 2.0 && f <= 0.015) {
    const bonus = Math.min(18, Math.round(8 + oi * 1.4 + (f < 0 ? Math.abs(f) * 200 : 0)));
    return { squeezeState: "SHORT_SQUEEZE_FUEL", squeezeLongBonus: bonus, squeezeShortBonus: -12 };
  }

  // 2) Long Crowd Trap: overheated funding + surging OI + chasing green -> high risk of long liquidation flush
  if (priceChg24hPct >= 1.0 && f >= 0.045 && oi >= 2.5) {
    return { squeezeState: "LONG_CROWD_TRAP", squeezeLongBonus: -14, squeezeShortBonus: 10 };
  }

  // 3) Capitulation Flush: steep OI wipeout + negative funding -> leverage cleared out
  if (oi <= -4.0 && f <= -0.015) {
    return { squeezeState: "CAPITULATION_FLUSH", squeezeLongBonus: 6, squeezeShortBonus: -8 };
  }

  return { squeezeState: "NEUTRAL", squeezeLongBonus: 0, squeezeShortBonus: 0 };
}

export function computeIdiosyncraticAlpha(params: {
  symbol: string;
  change24hPct: number;
  btcChange24hPct: number;
  atr4hPct: number;
}): number {
  const safeSigma24h = Math.max(2.5, params.atr4hPct * Math.SQRT2 * 1.732); // sqrt(6) scales 4h ATR to 24h vol
  const excess = params.change24hPct - params.btcChange24hPct;
  return Number(Math.max(-5, Math.min(5, excess / safeSigma24h)).toFixed(2));
}

async function fetchSingleSqueeze(binanceSymbol: string, priceChg24hPct: number): Promise<SqueezeAlphaMetrics | null> {
  const safeJson = async <T,>(url: string): Promise<T | null> => {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3_500) });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  };

  const [oiHist, prem] = await Promise.all([
    safeJson<Array<{ sumOpenInterest?: string }>>(
      `https://fapi.binance.com/futures/data/openInterestHist?symbol=${encodeURIComponent(binanceSymbol)}&period=1h&limit=5`
    ),
    safeJson<{ lastFundingRate?: string }>(
      `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${encodeURIComponent(binanceSymbol)}`
    ),
  ]);

  let oiChange4hPct: number | null = null;
  if (Array.isArray(oiHist) && oiHist.length >= 2) {
    const first = Number(oiHist[0]?.sumOpenInterest);
    const last = Number(oiHist[oiHist.length - 1]?.sumOpenInterest);
    if (Number.isFinite(first) && first > 0 && Number.isFinite(last) && last > 0) {
      oiChange4hPct = Number((((last - first) / first) * 100).toFixed(2));
    }
  }

  let fundingPct: number | null = null;
  const fRaw = Number(prem?.lastFundingRate);
  if (Number.isFinite(fRaw)) fundingPct = Number((fRaw * 100).toFixed(4));

  if (oiChange4hPct === null && fundingPct === null) return null;
  const cls = classifySqueezeSignal({ priceChg24hPct, oiChange4hPct, fundingPct });
  return { binanceSymbol, oiChange4hPct, fundingPct, ...cls };
}

export async function fetchSqueezeMetricsBatch(
  candidates: Array<{ binanceSymbol: string; change24hPct: number }>
): Promise<Map<string, SqueezeAlphaMetrics>> {
  const out = new Map<string, SqueezeAlphaMetrics>();
  await Promise.all(
    candidates.slice(0, 10).map(async (c) => {
      const m = await fetchSingleSqueeze(c.binanceSymbol, c.change24hPct);
      if (m) out.set(c.binanceSymbol, m);
    })
  );
  return out;
}
