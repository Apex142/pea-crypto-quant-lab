/**
 * Early-Breakout & Anti-Exhaustion Detector (15m closed bars):
 * Separates early momentum acceleration from late-chase FOMO exhaustion.
 * - H = rolling 4h Donchian high across the 16 completed 15m bars BEFORE the signal bar.
 * - Volume expansion >= 2.0x median of previous 32 closed 15m bars.
 * - Positive acceleration: a = r_15m - r_prev15m > 0.
 * - Anti-exhaustion: rejects immediate chase if price exceeds H by > 1.2 * ATR_15m.
 */
export interface EarlyBreakoutMetrics {
  earlyBreakout15m: boolean;
  isOverextended15m: boolean;
  volExpansion15m: number;
  accel15mPct: number;
  atr15mPct: number;
}

type Kline = Array<string | number>;

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function computeEarlyBreakout15m(k15: Kline[], livePrice: number): EarlyBreakoutMetrics {
  if (k15.length < 20 || !Number.isFinite(livePrice) || livePrice <= 0) {
    return { earlyBreakout15m: false, isOverextended15m: false, volExpansion15m: 1, accel15mPct: 0, atr15mPct: 0 };
  }
  const n = k15.length;
  const last = k15[n - 1];
  const prev = k15[n - 2];
  const prev2 = k15[n - 3];
  const closeLast = Number(last[4]);
  const closePrev = Number(prev[4]);
  const closePrev2 = Number(prev2[4]);
  const rLast = closePrev > 0 ? ((closeLast - closePrev) / closePrev) * 100 : 0;
  const rPrev = closePrev2 > 0 ? ((closePrev - closePrev2) / closePrev2) * 100 : 0;
  const accel15mPct = Number((rLast - rPrev).toFixed(3));

  const donchianWindow = k15.slice(Math.max(0, n - 17), n - 1);
  const donchianHigh4h = donchianWindow.length ? Math.max(...donchianWindow.map((c) => Number(c[2]))) : closeLast;

  const volWindow = k15.slice(Math.max(0, n - 33), n - 1).map((c) => Number(c[5]));
  const medVol = median(volWindow);
  const lastVol = Number(last[5]);
  const volExpansion15m = medVol > 0 ? Number((lastVol / medVol).toFixed(2)) : 1;

  let atrSum = 0;
  const atrStart = Math.max(1, n - 14);
  for (let i = atrStart; i < n; i++) {
    const hi = Number(k15[i][2]);
    const lo = Number(k15[i][3]);
    const pc = Number(k15[i - 1][4]);
    atrSum += Math.max(hi - lo, Math.abs(hi - pc), Math.abs(lo - pc));
  }
  const atr15m = atrSum / Math.max(1, n - atrStart);
  const atr15mPct = livePrice > 0 ? Number(((atr15m / livePrice) * 100).toFixed(3)) : 0;

  const closedAboveH = closeLast > donchianHigh4h && livePrice >= donchianHigh4h * 0.998;
  const extension = atr15m > 0 ? (livePrice - donchianHigh4h) / atr15m : 0;
  const isOverextended15m = closedAboveH && extension > 1.2;
  const earlyBreakout15m = closedAboveH && !isOverextended15m && volExpansion15m >= 2.0 && accel15mPct > 0;

  return { earlyBreakout15m, isOverextended15m, volExpansion15m, accel15mPct, atr15mPct };
}
