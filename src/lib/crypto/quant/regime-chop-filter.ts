export interface ChopRegimeMetrics {
  choppiness14: number; // [0, 100]: > 61.8 = pure sideways chop, < 38.2 = strong trend
  efficiencyRatio14: number; // [0, 1]: Kaufman ER (< 0.22 = whipsaw noise, > 0.40 = clean directional move)
  isChopShieldActive: boolean;
  label: "STRONG_TREND" | "MIXED" | "CHOP_SHIELD";
}

/**
 * F2 — Choppiness Index (CHOP_14) + Kaufman Efficiency Ratio (ER_14) with Hysteresis.
 * Prevents fee-bleed whipsaw losses during sideways choppy markets.
 * Exact formulas (with explicit zero-denominator protection per Codex audit):
 * - CHOP_14 = 100 * log10(sum(TR_14) / (HH_14 - LL_14)) / log10(14)
 * - ER_14   = |C_t - C_{t-14}| / sum(|C_i - C_{i-1}|)
 * Hysteresis: enters CHOP_SHIELD when CHOP > 61.8 && ER < 0.22; exits when CHOP < 55 || ER > 0.30.
 */
export function computeChopAndEfficiency(
  bars: Array<{ high: number; low: number; close: number }>,
  previouslyInChop = false,
  period = 14
): ChopRegimeMetrics {
  if (bars.length < period + 1) {
    return { choppiness14: 50, efficiencyRatio14: 0.35, isChopShieldActive: false, label: "MIXED" };
  }

  const slice = bars.slice(-(period + 1));
  let trSum = 0;
  let hh = -Infinity;
  let ll = Infinity;
  let pathLen = 0;

  for (let i = 1; i < slice.length; i++) {
    const cur = slice[i];
    const prevClose = slice[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    if (Number.isFinite(tr) && tr >= 0) trSum += tr;
    if (cur.high > hh) hh = cur.high;
    if (cur.low < ll) ll = cur.low;
    pathLen += Math.abs(cur.close - prevClose);
  }

  const range = hh - ll;
  let chop = 50;
  if (range <= 1e-12 || trSum <= 1e-12) {
    chop = 100; // completely flat / zero directional range = pure chop
  } else {
    const ratio = Math.max(1, trSum / range);
    chop = Math.max(0, Math.min(100, (100 * Math.log10(ratio)) / Math.log10(period)));
  }

  const netMove = Math.abs(slice[slice.length - 1].close - slice[0].close);
  const er = pathLen <= 1e-12 ? 0 : Math.max(0, Math.min(1, netMove / pathLen));

  // Hysteresis band prevents rapid flickering around the chop boundary
  const isChopShieldActive = previouslyInChop
    ? !(chop < 55.0 || er > 0.30)
    : chop > 61.8 && er < 0.22;

  const label: ChopRegimeMetrics["label"] = isChopShieldActive
    ? "CHOP_SHIELD"
    : chop < 42.0 && er >= 0.35
    ? "STRONG_TREND"
    : "MIXED";

  return {
    choppiness14: Number(chop.toFixed(1)),
    efficiencyRatio14: Number(er.toFixed(3)),
    isChopShieldActive,
    label,
  };
}
