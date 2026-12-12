/**
 * Shared Institutional CTA Module (<= 200 lines — Live / F3 Validator Parity):
 * - AQR / Man AHL / Rob Carver Multi-Speed Volatility-Scaled Time-Series Momentum (TSMOM)
 * - Carver Relative Position Buffering (No-Trade Band to crush turnover & 2x-cost bleed)
 * - Smooth Monotonic Drawdown Recovery Throttle (never deadlocks in zombie 0-exposure state)
 */

export interface TsmomForecastResult {
  forecast: number; // in [-1, 1], deadzoned in (-0.20, 0.20)
  dailySigma: number; // realized 20-bar log volatility
  targetWeight: number; // volatility-scaled signed weight before portfolio gross cap
}

export const DEFAULT_TSMOM_HORIZONS = [10, 30, 60] as const;

export function computeMultiSpeedTsmomForecast(params: {
  closes: number[];
  endIdx?: number;
  horizons?: readonly number[];
  shortCap?: number;
  targetDailyVol?: number;
  universeSize?: number;
  ddThrottle?: number;
}): TsmomForecastResult {
  const {
    closes,
    endIdx = closes.length - 1,
    horizons = DEFAULT_TSMOM_HORIZONS,
    shortCap = 0.25,
    targetDailyVol = 0.025,
    universeSize = 6,
    ddThrottle = 1.0,
  } = params;

  const maxH = Math.max(...horizons);
  if (endIdx < maxH || endIdx < 20 || endIdx >= closes.length) {
    return { forecast: 0, dailySigma: 0.03, targetWeight: 0 };
  }

  let vSum = 0;
  for (let k = endIdx - 19; k <= endIdx; k++) {
    const prev = closes[k - 1];
    const cur = closes[k];
    if (prev > 0 && cur > 0) {
      const lr = Math.log(cur / prev);
      vSum += lr * lr;
    }
  }
  const dailySigma = Math.max(0.015, Math.sqrt(vSum / 20));

  let rawF = 0;
  for (const h of horizons) {
    const base = closes[endIdx - h];
    const cur = closes[endIdx];
    if (base > 0 && cur > 0) {
      const z = Math.log(cur / base) / (dailySigma * Math.sqrt(h));
      rawF += Math.max(-1, Math.min(1, z / 1.5));
    }
  }
  let forecast = rawF / horizons.length;
  if (Math.abs(forecast) < 0.20) forecast = 0;
  if (forecast < 0) forecast *= shortCap;

  const rawW = (forecast * (targetDailyVol / dailySigma)) / Math.sqrt(Math.max(1, universeSize));
  const targetWeight = Math.max(-0.20, Math.min(0.35, rawW)) * ddThrottle;

  return {
    forecast: Number(forecast.toFixed(4)),
    dailySigma: Number(dailySigma.toFixed(4)),
    targetWeight: Number(targetWeight.toFixed(4)),
  };
}

/**
 * Rob Carver Relative Position Buffer:
 * Suppresses micro-rebalances that burn fees, while executing immediately on full exits or sign flips.
 */
export function shouldRebalancePosition(prevWeight: number, targetWeight: number): boolean {
  if (targetWeight === 0 && Math.abs(prevWeight) > 0.03) return true;
  if (targetWeight * prevWeight < 0) return true;
  const band = Math.max(0.08, 0.35 * Math.max(Math.abs(targetWeight), Math.abs(prevWeight)));
  return Math.abs(targetWeight - prevWeight) > band;
}

export function computeSmoothDrawdownThrottle(drawdownPct: number): number {
  const dd = Math.max(0, drawdownPct);
  if (dd >= 25) return 0.30;
  if (dd >= 10) return Number(Math.max(0.30, 1 - ((dd - 10) / 15) * 0.70).toFixed(3));
  return 1.0;
}
