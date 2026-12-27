import type { IntradayBreakoutSignal, LiveTickerQuote } from "./binance-scanner";

const ANCHORS = new Set(["BTC", "ETH", "SOL", "BNB"]);
const DEEP_SCAN_LIMIT = 30;

export function selectDeepScanQuotes(quotes: LiveTickerQuote[], heldKeys: Set<string>,
  impulses: ReadonlyMap<string, number>, nowMs: number, eligibleSymbols?: ReadonlySet<string>): LiveTickerQuote[] {
  const selected = new Map<string, LiveTickerQuote>();
  const add = (quote: LiveTickerQuote) => {
    if (selected.size < DEEP_SCAN_LIMIT) selected.set(quote.assetKey, quote);
  };
  quotes.filter((q) => heldKeys.has(q.assetKey)).forEach(add);
  quotes.filter((q) => ANCHORS.has(q.symbol.toUpperCase())).forEach(add);
  const liquid = quotes.filter((q) => q.quoteVolume24hUsd >= 1_000_000 && (!eligibleSymbols || eligibleSymbols.has(q.symbol.toUpperCase())));
  const breadth = liquid.filter((q) => !selected.has(q.assetKey)).sort((a, b) => a.assetKey.localeCompare(b.assetKey));
  const offset = (Math.floor(nowMs / 900_000) * 4) % Math.max(1, breadth.length);
  [...breadth.slice(offset), ...breadth.slice(0, offset)].slice(0, 4).forEach(add);

  const directionalScore = (q: LiveTickerQuote, sign: 1 | -1) => {
    const impulse = impulses.get(q.assetKey) ?? 0;
    const nearExtreme = sign === 1 ? q.priceUsd >= q.high24h * 0.985 : q.priceUsd <= q.low24h * 1.015;
    const earlyZone = sign === 1 && q.change24hPct >= 2 && q.change24hPct <= 14 ? 4 : 0;
    const dailyTrend = Math.max(-8, Math.min(12, sign * q.change24hPct));
    const lateMove = Math.max(0, sign * q.change24hPct - 20) * 0.35;
    return 7 * Math.max(-4, Math.min(4, sign * impulse)) + dailyTrend + earlyZone - lateMove + (nearExtreme ? 3 : 0)
      + Math.log10(q.quoteVolume24hUsd / 1e6);
  };
  const long = [...liquid].sort((a, b) => directionalScore(b, 1) - directionalScore(a, 1));
  const short = [...liquid].sort((a, b) => directionalScore(b, -1) - directionalScore(a, -1));
  for (let i = 0; i < liquid.length && selected.size < DEEP_SCAN_LIMIT; i++) {
    const nextLong = long.find((q) => !selected.has(q.assetKey));
    if (nextLong) add(nextLong);
    const nextShort = short.find((q) => !selected.has(q.assetKey));
    if (nextShort) add(nextShort);
  }
  return [...selected.values()];
}

export function selectDirectionalContext(signals: IntradayBreakoutSignal[], limit: number): IntradayBreakoutSignal[] {
  const usable = signals.filter((s) => s.hasCompleteHistory !== false);
  const longs = usable.filter((s) => s.aboveEma50_4h && s.aboveVwap15m).sort((a, b) =>
    Number(b.action === "BUY_BREAKOUT") - Number(a.action === "BUY_BREAKOUT") || b.explosiveScore - a.explosiveScore);
  const shorts = usable.filter((s) => !s.aboveEma50_4h && !s.aboveVwap15m).sort((a, b) =>
    Number(b.action === "SHORT_BREAKDOWN") - Number(a.action === "SHORT_BREAKDOWN") || b.shortScore - a.shortScore);
  const leading = Array.from({ length: Math.floor(limit / 2) }, (_, i) => [longs[i], shorts[i]]).flat().filter(Boolean);
  return [...new Map([...leading, ...usable].map((s) => [s.assetKey, s])).values()].slice(0, limit);
}
