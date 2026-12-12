export type BrainMode = "AUTO" | "CODEX" | "GEMINI" | "QUANT";

export interface LiveChartTick {
  time: string;
  equity: number;
  profit: number;
  ts?: number;
  dateLabel?: string;
}

export interface LiveBannerAlert {
  tone: "gain" | "loss" | "trigger";
  text: string;
}

export interface CycleProgressState {
  active: boolean;
  pct: number;
  logs: string[];
}

export const fmtUsd = (v: number, digits = 2): string => {
  const abs = Math.abs(v);
  const maxDigits = abs > 0 && abs < 0.01 ? 8 : abs > 0 && abs < 1 ? 5 : digits;
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: maxDigits,
  }).format(v);
};

export const fmtLocalTime = (iso: string | undefined): string => {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return String(iso).slice(11, 16);
  }
};

export const fmtCountdown = (sec: number | null): string => {
  if (sec === null || !Number.isFinite(sec)) return "—";
  const clamped = Math.max(0, Math.floor(sec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${m}m ${String(s).padStart(2, "0")}s`;
};

export const firstCleanSentence = (text: string | undefined): string => {
  if (!text) return "";
  const firstLine = text.split("\n")[0].trim();
  const match = /^.+?[.!?](?=\s|$)/.exec(firstLine);
  return match ? match[0] : firstLine.slice(0, 180);
};

export const playAlertTone = (kind: "gain" | "loss" | "trigger"): void => {
  try {
    const AudioCtx =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = kind === "loss" ? "triangle" : "sine";
    const now = ctx.currentTime;
    if (kind === "gain") {
      osc.frequency.setValueAtTime(523.25, now);
      osc.frequency.exponentialRampToValueAtTime(783.99, now + 0.14);
    } else if (kind === "loss") {
      osc.frequency.setValueAtTime(329.63, now);
      osc.frequency.exponentialRampToValueAtTime(220.0, now + 0.18);
    } else {
      osc.frequency.setValueAtTime(659.25, now);
      osc.frequency.exponentialRampToValueAtTime(880.0, now + 0.1);
    }
    gain.gain.setValueAtTime(0.06, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.start(now);
    osc.stop(now + 0.24);
  } catch {
    // ignore browser autoplay restriction
  }
};

/* eslint-disable @typescript-eslint/no-explicit-any */
export function computeLivePortfolioMark(proj: any, livePrices: Record<string, number>) {
  const livePositions = (proj?.positions ?? []).map((p: any) => {
    const wsPrice = livePrices[String(p.symbol).toUpperCase()] ?? p.lastPriceUsd;
    const isShort = p.direction === "SHORT";
    const costVal = p.qty * p.avgEntryPriceUsd;
    const uPnl = isShort ? (p.avgEntryPriceUsd - wsPrice) * p.qty : p.qty * wsPrice - costVal;
    const mktVal = isShort ? Math.max(0, costVal + uPnl) : p.qty * wsPrice;
    const uPnlPct = costVal > 0 ? (uPnl / costVal) * 100 : 0;
    return {
      ...p,
      lastPriceUsd: wsPrice,
      marketValueUsd: Number(mktVal.toFixed(4)),
      unrealizedPnlUsd: Number(uPnl.toFixed(3)),
      unrealizedPnlPct: Number(uPnlPct.toFixed(2)),
    };
  });
  const livePositionsValueUsd = livePositions.reduce((a: number, p: any) => a + p.marketValueUsd, 0);
  const liveTotalEquityUsd = proj ? Number((proj.cashUsd + livePositionsValueUsd).toFixed(4)) : 0;
  const profitUsd = proj ? Number((liveTotalEquityUsd - proj.initialVirtualEquityUsd).toFixed(3)) : 0;
  const profitPct = proj && proj.initialVirtualEquityUsd > 0 ? (profitUsd / proj.initialVirtualEquityUsd) * 100 : 0;
  return { livePositions, livePositionsValueUsd, liveTotalEquityUsd, profitUsd, profitPct };
}

