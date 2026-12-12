"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  Bell,
  Bot,
  CheckCircle2,
  Flame,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  Volume2,
  VolumeX,
  Zap,
} from "lucide-react";
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import MascotChatOverlay from "./MascotChatOverlay";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LiveCockpitProps {
  onOpenAsset: (assetKey: string) => void;
  onRefreshGlobal: () => Promise<void>;
}

const fmtUsd = (v: number, digits = 2) => {
  const abs = Math.abs(v);
  const maxDigits = abs > 0 && abs < 0.01 ? 8 : abs > 0 && abs < 1 ? 5 : digits;
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: maxDigits,
  }).format(v);
};

const fmtLocalTime = (iso: string | undefined) => {
  if (!iso) return "";
  try {
    return new Date(iso).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return String(iso).slice(11, 16);
  }
};

const firstCleanSentence = (text: string | undefined) => {
  if (!text) return "";
  const firstLine = text.split("\n")[0].trim();
  const match = /^.+?[.!?](?=\s|$)/.exec(firstLine);
  return match ? match[0] : firstLine.slice(0, 180);
};

const playAlertTone = (kind: "gain" | "loss" | "trigger") => {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
    // ignore autoplay restriction
  }
};

export default function LiveProfitCockpit({ onOpenAsset, onRefreshGlobal }: LiveCockpitProps) {
  const [live, setLive] = useState<any>(null);
  const [signals, setSignals] = useState<any[]>([]);
  const [lastActions, setLastActions] = useState<string[]>([]);
  const [aiCycles, setAiCycles] = useState<any[]>([]);
  const [mlSummary, setMlSummary] = useState<any>(null);
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});
  const [livePriceChanges, setLivePriceChanges] = useState<Record<string, number>>({});
  const [liveChartTicks, setLiveChartTicks] = useState<Array<{ time: string; equity: number; profit: number }>>([]);
  const [liveBannerAlert, setLiveBannerAlert] = useState<{ tone: "gain" | "loss" | "trigger"; text: string } | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const [wsConnected, setWsConnected] = useState(false);
  const [brainMode, setBrainMode] = useState<"AUTO" | "CODEX" | "GEMINI" | "QUANT">("AUTO");
  const [aiCadenceMin, setAiCadenceMin] = useState<number>(5);
  const [autoPilotOn, setAutoPilotOn] = useState(false);
  const [cloudConfigured, setCloudConfigured] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ active: boolean; pct: number; logs: string[] }>({
    active: false,
    pct: 0,
    logs: [],
  });
  const baselinePricesRef = React.useRef<Record<string, { price: number; at: number }>>({});
  const lastAlgoTriggerRef = React.useRef<number>(0);
  const lastProfitZoneRef = React.useRef<"UP" | "DOWN" | "FLAT">("FLAT");
  const busyRef = React.useRef<string | null>(null);
  busyRef.current = busy;
  const autoPilotOnRef = React.useRef<boolean>(false);
  autoPilotOnRef.current = autoPilotOn;
  const soundOnRef = React.useRef<boolean>(true);
  soundOnRef.current = soundOn;
  const runCycleRef = React.useRef<(fresh?: boolean) => Promise<void>>(async () => {});

  const syncControlStateToServer = useCallback(
    async (patch: { enabled?: boolean; brain?: "AUTO" | "CODEX" | "GEMINI" | "QUANT"; cadenceMin?: number }) => {
      try {
        await fetch("/api/crypto/autonomous", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(patch),
        });
      } catch {
        // ignore transient network glitches
      }
    },
    []
  );

  const fetchLive = useCallback(async (refresh = true) => {
    try {
      const [res, autoRes] = await Promise.all([
        fetch(`/api/crypto/live?refresh=${refresh ? "1" : "0"}`, { cache: "no-store" }),
        fetch("/api/crypto/autonomous", { cache: "no-store" }),
      ]);
      if (res.ok) setLive(await res.json());
      if (autoRes.ok) {
        const ad = await autoRes.json();
        setAiCycles(ad.cycles ?? []);
        if (ad.mlSummary) setMlSummary(ad.mlSummary);
        if (ad.controlState) {
          setAutoPilotOn(Boolean(ad.controlState.enabled));
          if (["AUTO", "CODEX", "GEMINI", "QUANT"].includes(ad.controlState.brain)) {
            setBrainMode(ad.controlState.brain);
          }
          if (typeof ad.controlState.cadenceMin === "number") {
            setAiCadenceMin(ad.controlState.cadenceMin);
          }
        }
        if (Array.isArray(ad.lastSignals) && ad.lastSignals.length > 0) {
          setSignals((prev) => (prev.length > 0 ? prev : ad.lastSignals));
        }
        if (ad.cloudSync) {
          setCloudConfigured(Boolean(ad.cloudSync.configured));
        }
      }
    } catch {
      // ignore transient network glitches
    }
  }, []);

  const runAutonomousCycle = useCallback(
    async (startFresh100 = false, enableAutonomous?: boolean) => {
      setBusy("cycle");
      const ts = () => new Date().toLocaleTimeString("fr-FR", { hour12: false });
      setProgress({
        active: true,
        pct: 3,
        logs: [`[${ts()}] Démarrage du cycle autonome (${brainMode})${startFresh100 ? " avec capital 100 $" : ""}...`],
      });
      setMsg(null);
      try {
        const res = await fetch("/api/crypto/autonomous", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            preferredBrain: brainMode,
            startFresh100,
            enableAutonomous,
            cadenceMin: aiCadenceMin,
          }),
        });
        if (!res.ok || !res.body) {
          throw new Error(`Erreur serveur HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const events = buf.split("\n\n");
          buf = events.pop() ?? "";
          for (const ev of events) {
            const evName = /event: (\w+)/.exec(ev)?.[1];
            const dataLine = /data: (.*)/s.exec(ev)?.[1];
            if (!evName || !dataLine) continue;
            const payload = JSON.parse(dataLine);
            if (evName === "progress") {
              setProgress((p) => ({
                active: true,
                pct: payload.pct ?? p.pct,
                logs: [...p.logs.slice(-14), `[${ts()}] ${payload.detail}`],
              }));
            } else if (evName === "result") {
              setLive(payload);
              setSignals(payload.signals ?? []);
              setLastActions(payload.actionsExecuted ?? []);
              setAiCycles(payload.cycles ?? []);
              if (payload.mlSummary) setMlSummary(payload.mlSummary);
              const st = payload.contextStats;
              setMsg(
                `Agent Autonome (${payload.brainUsed}) : ${payload.ordersExecuted} ordre(s) • Régime ${payload.regime} • Contexte IA : ${st?.candidatesAnalyzed ?? 0} cryptos, ${st?.orderbooksFetched ?? 0} carnets d'ordres, ${st?.newsCount ?? 0} actus.`
              );
              await onRefreshGlobal();
            } else if (evName === "error") {
              throw new Error(payload.error || "Erreur Agent Autonome");
            }
          }
        }
      } catch (e) {
        const errTxt = e instanceof Error ? e.message : "Erreur cycle autonome";
        setMsg(`Erreur : ${errTxt}`);
        setProgress((p) => ({
          active: false,
          pct: p.pct,
          logs: [...p.logs.slice(-14), `[${ts()}] ✗ ${errTxt}`],
        }));
      } finally {
        setBusy(null);
        setProgress((p) => ({ ...p, active: false }));
      }
    },
    [brainMode, aiCadenceMin, onRefreshGlobal]
  );
  runCycleRef.current = runAutonomousCycle;

  const startAutonomous100 = async () => {
    setAutoPilotOn(true);
    await runAutonomousCycle(true, true);
  };

  useEffect(() => {
    fetchLive(true);
    const priceTimer = setInterval(() => fetchLive(false), 30_000);
    return () => clearInterval(priceTimer);
  }, [fetchLive]);

  // 1-SECOND REAL-TIME BINANCE PUBLIC WEBSOCKET (0 API QUOTA, 100% FREE!)
  const openSymbolsKey = (live?.portfolio?.positions ?? [])
    .map((p: any) => String(p.symbol).toLowerCase())
    .sort()
    .join(",");

  useEffect(() => {
    const baseSyms = ["btc", "eth", "sol", "sui", "pepe", "render", "doge", "avax", "link", "aave"];
    const extra = openSymbolsKey ? openSymbolsKey.split(",").filter(Boolean) : [];
    const unique = Array.from(new Set([...baseSyms, ...extra])).slice(0, 18);
    const streams = unique.map((s) => `${s}usdt@miniTicker`).join("/");

    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket(`wss://data-stream.binance.vision/stream?streams=${streams}`);
      ws.onopen = () => setWsConnected(true);
      ws.onclose = () => setWsConnected(false);
      ws.onerror = () => setWsConnected(false);
      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data) as { data?: { s?: string; c?: string; o?: string } };
          const sym = parsed.data?.s?.replace(/USDT$/, "");
          const price = Number(parsed.data?.c);
          const open24 = Number(parsed.data?.o);
          if (sym && Number.isFinite(price) && price > 0) {
            setLivePrices((prev) => (prev[sym] === price ? prev : { ...prev, [sym]: price }));
            if (Number.isFinite(open24) && open24 > 0) {
              const chg24 = Number((((price - open24) / open24) * 100).toFixed(2));
              setLivePriceChanges((prev) => (prev[sym] === chg24 ? prev : { ...prev, [sym]: chg24 }));
            }

            // Algorithmic Pre-Trigger: detect a >= 1.5% impulse move within 90 seconds to wake AI BEFORE the 5m timer!
            const nowMs = Date.now();
            const base = baselinePricesRef.current[sym];
            if (!base || nowMs - base.at > 90_000) {
              baselinePricesRef.current[sym] = { price, at: nowMs };
            } else {
              const movePct = ((price - base.price) / base.price) * 100;
              if (Math.abs(movePct) >= 1.5 && nowMs - lastAlgoTriggerRef.current > 90_000 && !busyRef.current) {
                lastAlgoTriggerRef.current = nowMs;
                baselinePricesRef.current[sym] = { price, at: nowMs };
                setLiveBannerAlert({
                  tone: "trigger",
                  text: `⚡ Impulsion Algo détectée sur ${sym} (${movePct >= 0 ? "+" : ""}${movePct.toFixed(2)} % en <90s) → déclenchement IA immédiat !`,
                });
                if (soundOnRef.current) playAlertTone("trigger");
                if (autoPilotOnRef.current) {
                  runCycleRef.current(false);
                }
              }
            }
          }
        } catch {
          // ignore malformed tick
        }
      };
    } catch {
      setWsConnected(false);
    }

    return () => {
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, [openSymbolsKey]);

  // Quota-safe autonomous AI loop (3 / 5 / 15 min cadence so Codex/Gemini quotas are never burned!)
  useEffect(() => {
    if (!autoPilotOn) return;
    const botTimer = setInterval(() => {
      runAutonomousCycle(false);
    }, aiCadenceMin * 60_000);
    return () => clearInterval(botTimer);
  }, [autoPilotOn, aiCadenceMin, runAutonomousCycle]);

  const proj = live?.portfolio;
  const tracker = live?.tracker30d;

  // Compute 1-second real-time mark-to-market equity from WebSocket prices (LONG & SHORT)!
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
      marketValueUsd: Number(mktVal.toFixed(2)),
      unrealizedPnlUsd: Number(uPnl.toFixed(2)),
      unrealizedPnlPct: Number(uPnlPct.toFixed(2)),
    };
  });
  const livePositionsValueUsd = livePositions.reduce((a: number, p: any) => a + p.marketValueUsd, 0);
  const liveTotalEquityUsd = proj ? Number((proj.cashUsd + livePositionsValueUsd).toFixed(2)) : 0;
  const profitUsd = proj ? Number((liveTotalEquityUsd - proj.initialVirtualEquityUsd).toFixed(2)) : 0;
  const profitPct = proj && proj.initialVirtualEquityUsd > 0 ? (profitUsd / proj.initialVirtualEquityUsd) * 100 : 0;
  const isUp = profitUsd >= 0;

  // Real-time 2-second chart point recorder + Gain/Loss transition notification + Stop/Profit-Lock Pre-Trigger!
  useEffect(() => {
    if (!proj || liveTotalEquityUsd <= 0) return;
    const t = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    setLiveChartTicks((prev) => {
      const last = prev[prev.length - 1];
      if (last && last.equity === liveTotalEquityUsd && prev.length > 0 && last.time.slice(0, 7) === t.slice(0, 7)) {
        return prev;
      }
      return [...prev.slice(-119), { time: t, equity: liveTotalEquityUsd, profit: profitUsd }];
    });

    // Detect Gain vs Loss zone crossover for real-time green/red notification!
    const nextZone: "UP" | "DOWN" | "FLAT" = profitUsd >= 0.01 ? "UP" : profitUsd <= -0.01 ? "DOWN" : "FLAT";
    if (nextZone !== "FLAT" && nextZone !== lastProfitZoneRef.current) {
      lastProfitZoneRef.current = nextZone;
      setLiveBannerAlert({
        tone: nextZone === "UP" ? "gain" : "loss",
        text:
          nextZone === "UP"
            ? `🟢 EN GAIN EN DIRECT : +${fmtUsd(profitUsd)} (+${profitPct.toFixed(2)} %) !`
            : `🔴 EN PERTE EN DIRECT : ${fmtUsd(profitUsd)} (${profitPct.toFixed(2)} %) — surveillance des stops active.`,
      });
      if (soundOn) playAlertTone(nextZone === "UP" ? "gain" : "loss");
    }

    // Algorithmic Pre-Trigger on open positions: stop proximity (<0.8%) or profit-lock (+10%/+20%)
    const nowMs = Date.now();
    if (autoPilotOn && !busyRef.current && nowMs - lastAlgoTriggerRef.current > 90_000) {
      for (const p of livePositions) {
        const stop = Number(p.stopLossUsd ?? 0);
        const distStopPct = stop > 0 && p.lastPriceUsd > 0 ? Math.abs(p.lastPriceUsd - stop) / p.lastPriceUsd * 100 : 99;
        if (distStopPct <= 0.8 || p.unrealizedPnlPct >= 10) {
          lastAlgoTriggerRef.current = nowMs;
          setLiveBannerAlert({
            tone: p.unrealizedPnlPct >= 10 ? "gain" : "trigger",
            text:
              p.unrealizedPnlPct >= 10
                ? `🚀 ${p.symbol} atteint +${p.unrealizedPnlPct} % → activation IA immédiate pour sécuriser les gains !`
                : `⚠ ${p.symbol} proche de son stop (${distStopPct.toFixed(2)} %) → vérification IA & protection immédiate !`,
          });
          if (soundOn) playAlertTone(p.unrealizedPnlPct >= 10 ? "gain" : "trigger");
          runAutonomousCycle(false);
          break;
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveTotalEquityUsd]);

  const histPoints = (live?.equityHistory ?? []).map((pt: any) => ({
    time: fmtLocalTime(pt.recordedAt),
    equity: pt.totalEquityUsd,
    profit: pt.profitUsd,
  }));
  const chartData = [...histPoints.slice(-40), ...liveChartTicks];
  const isLiveProfit = profitUsd >= 0.005;
  const isLiveLoss = profitUsd <= -0.005;
  const chartColor = isLiveLoss ? "#ef4444" : "#10b981";

  return (
    <div className="space-y-4">
      {/* GIANT SIMPLE LIVE PROFIT BANNER */}
      <div
        className={`rounded-2xl border p-6 transition-colors duration-500 ${
          isLiveLoss
            ? "border-red-500/50 bg-gradient-to-br from-slate-900 via-slate-900 to-red-950/35"
            : isLiveProfit
            ? "border-emerald-500/50 bg-gradient-to-br from-slate-900 via-slate-900 to-emerald-950/35"
            : "border-slate-800 bg-gradient-to-br from-slate-900 via-slate-900 to-fuchsia-950/30"
        }`}
      >
        {/* LIVE REAL-TIME TAPE TICKER (0 QUOTA WEBSOCKET) */}
        {Object.keys(livePrices).length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-2 border-b border-slate-800/80 pb-3 text-[11px]">
            <span className="font-bold uppercase tracking-wider text-slate-500">Live 1s :</span>
            {["BTC", "ETH", "SOL", "SUI", "AAVE", "RENDER", "PEPE", "DOGE"].map((sym) => {
              const px = livePrices[sym];
              if (!px) return null;
              const chg = livePriceChanges[sym];
              return (
                <span key={sym} className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-950/70 px-2 py-0.5 font-mono">
                  <span className="font-bold text-slate-200">{sym}</span>
                  <span className="text-slate-300">{fmtUsd(px, px > 100 ? 0 : 2)}</span>
                  {chg !== undefined && (
                    <span className={chg >= 0 ? "text-emerald-400" : "text-red-400"}>
                      {chg >= 0 ? "+" : ""}
                      {chg.toFixed(1)}%
                    </span>
                  )}
                </span>
              );
            })}
          </div>
        )}

        {/* REAL-TIME GAIN / LOSS / ALGO TRIGGER NOTIFICATION */}
        {liveBannerAlert && (
          <div
            className={`mb-4 flex items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs font-bold shadow ${
              liveBannerAlert.tone === "gain"
                ? "border-emerald-400/60 bg-emerald-500/20 text-emerald-100"
                : liveBannerAlert.tone === "loss"
                ? "border-red-400/60 bg-red-500/20 text-red-100"
                : "border-fuchsia-400/60 bg-fuchsia-500/20 text-fuchsia-100"
            }`}
          >
            <span className="flex items-center gap-2">
              <Bell className="h-4 w-4 animate-bounce" />
              {liveBannerAlert.text}
            </span>
            <button onClick={() => setLiveBannerAlert(null)} className="text-[10px] opacity-75 hover:opacity-100">
              OK
            </button>
          </div>
        )}
        <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
              <span className={`inline-block h-2 w-2 rounded-full ${wsConnected ? "animate-ping bg-emerald-400" : "bg-amber-400"}`} />
              {wsConnected
                ? "Profit en Direct à la Seconde (Binance WebSocket • 0 quota API)"
                : "Profit en Direct (Prix réels Binance)"}
            </div>
            <div className="mt-2 flex flex-wrap items-baseline gap-4">
              <span className="text-4xl font-extrabold tracking-tight text-white">
                {proj ? fmtUsd(liveTotalEquityUsd) : "—"}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1 text-lg font-bold ${
                  isUp ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"
                }`}
              >
                {isUp ? <TrendingUp className="h-5 w-5" /> : <TrendingDown className="h-5 w-5" />}
                {profitUsd >= 0 ? "+" : ""}
                {fmtUsd(profitUsd)} ({profitPct >= 0 ? "+" : ""}
                {profitPct.toFixed(2)} %)
              </span>
            </div>
            <div className="mt-2 flex flex-wrap gap-4 text-xs text-slate-400">
              <span>Départ : <strong className="text-slate-200">{proj ? fmtUsd(proj.initialVirtualEquityUsd) : "—"}</strong></span>
              <span>Cash libre : <strong className="text-slate-200">{proj ? fmtUsd(proj.cashUsd) : "—"}</strong></span>
              <span>Investi : <strong className="text-slate-200">{proj ? fmtUsd(livePositionsValueUsd) : "—"}</strong></span>
              <span>Frais réels simulés : <strong className="text-slate-200">{proj ? fmtUsd(proj.totalFeesUsd) : "—"}</strong></span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={brainMode}
              onChange={(e) => {
                const next = e.target.value as typeof brainMode;
                setBrainMode(next);
                syncControlStateToServer({ brain: next });
              }}
              className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-3 text-xs font-semibold text-slate-200"
              title="Cerveau de décision IA"
            >
              <option value="AUTO">Cerveau : Auto (Codex / Gemini + Quant)</option>
              <option value="CODEX">Cerveau : Codex CLI + Quant</option>
              <option value="QUANT">Cerveau : Algo Quant Instantané (0 quota)</option>
            </select>
            <select
              value={aiCadenceMin}
              onChange={(e) => {
                const next = Number(e.target.value);
                setAiCadenceMin(next);
                syncControlStateToServer({ cadenceMin: next });
              }}
              className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-3 text-xs font-semibold text-slate-300"
              title="Fréquence d'appel IA (protège tes quotas)"
            >
              <option value={3}>IA : /3 min</option>
              <option value={5}>IA : /5 min (éco)</option>
              <option value={15}>IA : /15 min (ultra-éco)</option>
            </select>
            <button
              onClick={() => {
                if (!autoPilotOn) {
                  setAutoPilotOn(true);
                  syncControlStateToServer({ enabled: true, brain: brainMode, cadenceMin: aiCadenceMin });
                  runAutonomousCycle(false, true);
                } else {
                  setAutoPilotOn(false);
                  syncControlStateToServer({ enabled: false });
                }
              }}
              disabled={busy !== null}
              className={`inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold shadow-lg transition disabled:opacity-50 ${
                autoPilotOn
                  ? "border border-emerald-400 bg-emerald-600 text-white shadow-emerald-600/25"
                  : "bg-fuchsia-600 text-white shadow-fuchsia-600/25 hover:bg-fuchsia-500"
              }`}
            >
              {autoPilotOn ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              {busy === "cycle"
                ? "IA + Quant en délibération…"
                : autoPilotOn
                ? cloudConfigured
                  ? "ACTIF H24 CLOUD (Pause)"
                  : "AGENT AUTONOME ACTIF (Pause)"
                : "Lancer l'Agent 100% Autonome"}
            </button>
            <button
              onClick={startAutonomous100}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/50 bg-amber-500/15 px-3.5 py-3 text-xs font-bold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
            >
              <Rocket className="h-3.5 w-3.5" />
              Démarrer 100 $ Autonome
            </button>
            <button
              onClick={() => runAutonomousCycle(false)}
              disabled={busy !== null}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-3 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              title="Exécuter 1 cycle IA + Quant maintenant"
            >
              <Zap className="h-3.5 w-3.5 text-fuchsia-300" /> 1 Cycle
            </button>
            <button
              onClick={() => setSoundOn((s) => !s)}
              className={`rounded-xl border p-3 transition ${
                soundOn ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" : "border-slate-700 bg-slate-900 text-slate-500"
              }`}
              title={soundOn ? "Alertes sonores actives" : "Alertes sonores coupées"}
            >
              {soundOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
            </button>
            <button
              onClick={() => fetchLive(true)}
              className="rounded-xl border border-slate-700 bg-slate-900 p-3 text-slate-300 hover:bg-slate-800"
              title="Rafraîchir les prix live"
            >
              <RefreshCw className="h-4 w-4" />
            </button>
          </div>
        </div>

        {(progress.active || progress.logs.length > 0) && (
          <div className="mt-4 rounded-xl border border-fuchsia-500/35 bg-slate-950/85 p-3">
            <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-fuchsia-200">
              <span className="flex items-center gap-2">
                {progress.active && <span className="inline-block h-2 w-2 animate-ping rounded-full bg-fuchsia-400" />}
                Journal Temps Réel de l&apos;Agent Autonome
              </span>
              <span>{progress.pct} %</span>
            </div>
            <div className="mb-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-gradient-to-r from-fuchsia-500 to-emerald-400 transition-all duration-300"
                style={{ width: `${progress.pct}%` }}
              />
            </div>
            <div className="max-h-36 space-y-0.5 overflow-y-auto font-mono text-[11px] text-slate-300">
              {progress.logs.map((l, i) => (
                <div key={i}>{l}</div>
              ))}
            </div>
          </div>
        )}

        {msg && (
          <div className="mt-3 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100">
            {msg}
          </div>
        )}
        {lastActions.length > 0 && (
          <div className="mt-2 space-y-1 text-xs text-slate-300">
            {lastActions.map((a, i) => (
              <div key={i}>• {a}</div>
            ))}
          </div>
        )}
      </div>

      {/* LIVE PROFIT CURVE + 30-DAY OPERATIONAL TRACKER */}
      <div className="grid gap-4 lg:grid-cols-3">
        <section
          className={`rounded-xl border p-4 transition-colors duration-500 lg:col-span-2 ${
            isLiveLoss
              ? "border-red-500/50 bg-red-950/15"
              : isLiveProfit
              ? "border-emerald-500/50 bg-emerald-950/15"
              : "border-slate-800 bg-slate-900/60"
          }`}
        >
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <Activity className={`h-4 w-4 ${isLiveLoss ? "text-red-400" : "text-emerald-400"}`} />
              Courbe du Capital en Temps Réel (Vert = Gain • Rouge = Perte)
            </h3>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                isLiveLoss
                  ? "bg-red-500/20 text-red-300"
                  : isLiveProfit
                  ? "bg-emerald-500/20 text-emerald-300"
                  : "bg-slate-800 text-slate-400"
              }`}
            >
              {isLiveLoss ? "EN PERTE" : isLiveProfit ? "EN GAIN" : "NEUTRE"} • {chartData.length} pts live
            </span>
          </div>
          {chartData.length >= 2 ? (
            <div className="h-60 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData}>
                  <defs>
                    <linearGradient id="liveEqGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor={chartColor} stopOpacity={0.45} />
                      <stop offset="95%" stopColor={chartColor} stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                  <XAxis dataKey="time" tick={{ fill: "#94a3b8", fontSize: 10 }} minTickGap={25} />
                  <YAxis domain={["auto", "auto"]} tick={{ fill: "#94a3b8", fontSize: 11 }} />
                  <Tooltip
                    contentStyle={{ backgroundColor: "#0f172a", borderColor: "#334155", borderRadius: "8px", fontSize: "12px" }}
                  />
                  {proj && (
                    <ReferenceLine
                      y={proj.initialVirtualEquityUsd}
                      stroke="#64748b"
                      strokeDasharray="4 4"
                      label={{ value: `Départ ${proj.initialVirtualEquityUsd}$`, fill: "#94a3b8", fontSize: 10, position: "insideTopRight" }}
                    />
                  )}
                  <Area
                    type="monotone"
                    dataKey="equity"
                    name="Capital Virtuel ($)"
                    stroke={chartColor}
                    fill="url(#liveEqGrad)"
                    strokeWidth={2.5}
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="flex h-60 items-center justify-center text-xs text-slate-500">
              Clique sur « Démarrer 100 $ Autonome » : la courbe se trace en direct à la seconde (vert en gain, rouge en perte).
            </div>
          )}
        </section>

        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
              <ShieldCheck className="h-4 w-4 text-sky-300" /> Validation Opérationnelle 30 Jours
            </h3>
            {tracker && (
              <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-bold text-sky-300">
                Jour {tracker.daysElapsed} / {tracker.targetDays}
              </span>
            )}
          </div>
          {tracker && (
            <div className="space-y-3 text-xs">
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                <div className="h-full bg-sky-500 transition-all" style={{ width: `${tracker.progressPct}%` }} />
              </div>
              <div className="space-y-1.5">
                {tracker.readinessChecks.map((c: any, i: number) => {
                  const isProfitCheck = String(c.label).includes("Profit net positif");
                  const passed = isProfitCheck ? profitUsd > 0 : c.passed;
                  const detail = isProfitCheck
                    ? `${profitUsd >= 0 ? "+" : ""}${profitUsd.toFixed(2)} $ (${profitPct >= 0 ? "+" : ""}${profitPct.toFixed(2)} %)`
                    : c.detail;
                  return (
                    <div key={i} className="flex items-center justify-between gap-2 rounded bg-slate-950/60 px-2.5 py-1.5">
                      <span className="flex items-center gap-1.5 text-slate-300">
                        <CheckCircle2 className={`h-3.5 w-3.5 ${passed ? "text-emerald-400" : "text-slate-600"}`} />
                        {c.label}
                      </span>
                      <span className={passed ? "font-semibold text-emerald-300" : "text-slate-400"}>{detail}</span>
                    </div>
                  );
                })}
              </div>
              <div className="rounded-lg border border-slate-700 bg-slate-950/70 p-2.5 text-[11px] text-slate-300">
                Statut :{" "}
                <strong className={tracker.verdict === "PRET_POUR_PASSAGE_REEL" ? "text-emerald-300" : "text-amber-300"}>
                  {tracker.verdict === "PRET_POUR_PASSAGE_REEL"
                    ? "OPÉRATIONNEL (5/5 critères validés sur 30 jours)"
                    : tracker.verdict === "AJUSTEMENT_REQUIS"
                    ? "AJUSTEMENT REQUIS (drawdown > 30 %)"
                    : "EN COURS DE VALIDATION LIVE (30 jours)"}
                </strong>
              </div>
            </div>
          )}
        </section>
      </div>

      {/* OPEN POSITIONS + LIVE 1H/4H EXPLOSIVE SCANNER */}
      <div className="grid gap-4 lg:grid-cols-2">
        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <h3 className="mb-3 text-sm font-semibold text-slate-100">
            Positions Ouvertes en Direct ({proj?.positions?.length ?? 0} / 3 max)
          </h3>
          <table className="w-full text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="py-1.5 text-left">Crypto</th>
                <th className="text-right">Entrée</th>
                <th className="text-right">Prix Live</th>
                <th className="text-right">Profit Live</th>
                <th className="text-right">Stop Suiveur 4h</th>
              </tr>
            </thead>
            <tbody>
              {livePositions.map((p: any) => (
                <tr
                  key={p.assetKey}
                  onClick={() => onOpenAsset(p.assetKey)}
                  className="cursor-pointer border-t border-slate-800/70 hover:bg-slate-800/40"
                >
                  <td className="py-2 font-bold text-white">
                    <span
                      className={`mr-1.5 rounded px-1.5 py-0.5 text-[9px] font-extrabold ${
                        p.direction === "SHORT" ? "bg-red-500/20 text-red-300" : "bg-emerald-500/20 text-emerald-300"
                      }`}
                    >
                      {p.direction ?? "LONG"}
                    </span>
                    {p.symbol} <span className="font-normal text-slate-400">({p.weightPct} %)</span>
                  </td>
                  <td className="text-right text-slate-400">{fmtUsd(p.avgEntryPriceUsd)}</td>
                  <td className="text-right text-slate-100">{fmtUsd(p.lastPriceUsd)}</td>
                  <td className={`text-right font-bold ${p.unrealizedPnlUsd >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                    {p.unrealizedPnlUsd >= 0 ? "+" : ""}
                    {fmtUsd(p.unrealizedPnlUsd)} ({p.unrealizedPnlPct >= 0 ? "+" : ""}
                    {p.unrealizedPnlPct} %)
                  </td>
                  <td className="text-right text-amber-300">{p.stopLossUsd ? fmtUsd(p.stopLossUsd) : "—"}</td>
                </tr>
              ))}
              {!(proj?.positions?.length > 0) && (
                <tr>
                  <td colSpan={5} className="py-6 text-center text-slate-500">
                    100 % en cash virtuel. L&apos;Agent Autonome protège ton capital et achètera dès qu&apos;un signal propre (Breakout 4h ou Rebond Capitulation) apparaît.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>

        <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
          <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-100">
            <Flame className="h-4 w-4 text-fuchsia-400" /> Scanner Intraday Live 15m / 1h / 4h (Long &amp; Short)
          </h3>
          <div className="max-h-64 overflow-y-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-slate-900 text-slate-500">
                <tr>
                  <th className="py-1.5 text-left">Crypto</th>
                  <th className="text-right">24h</th>
                  <th className="text-right">RVOL / RSI15m</th>
                  <th className="text-right">L / S</th>
                  <th className="text-left pl-2">Signal 15m/4h</th>
                </tr>
              </thead>
              <tbody>
                {signals.map((s) => (
                  <tr
                    key={s.assetKey}
                    onClick={() => onOpenAsset(s.assetKey)}
                    className="cursor-pointer border-t border-slate-800/70 hover:bg-slate-800/40"
                    title={s.reason}
                  >
                    <td className="py-1.5 font-semibold text-slate-100">
                      {s.symbol} <span className="font-normal text-slate-400">{fmtUsd(s.priceUsd)}</span>
                    </td>
                    <td className={`text-right ${s.change24hPct >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                      {s.change24hPct >= 0 ? "+" : ""}
                      {s.change24hPct} %
                    </td>
                    <td className="text-right text-slate-300">
                      <span className={s.rvol1h >= 1.2 ? "font-bold text-fuchsia-300" : "text-slate-400"}>{s.rvol1h}×</span>
                      {" / "}
                      <span className="text-slate-400">{s.rsi15m ?? "—"}</span>
                    </td>
                    <td className="text-right font-mono text-[11px]">
                      <span className="text-emerald-300">{s.explosiveScore}</span>/
                      <span className="text-red-300">{s.shortScore ?? 0}</span>
                    </td>
                    <td className="pl-2">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          s.action === "BUY_BREAKOUT"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : s.action === "SHORT_BREAKDOWN"
                            ? "bg-red-500/25 text-red-200"
                            : s.action === "HOLD_STRONG"
                            ? "bg-fuchsia-500/20 text-fuchsia-300"
                            : s.action === "AVOID"
                            ? "bg-slate-800 text-slate-500"
                            : "bg-slate-800 text-slate-400"
                        }`}
                      >
                        {s.action}
                      </span>
                    </td>
                  </tr>
                ))}
                {!signals.length && (
                  <tr>
                    <td colSpan={5} className="py-6 text-center text-slate-500">
                      Clique « 1 Cycle » ou « Lancer l&apos;Agent 100% Autonome » pour analyser en direct le Top 10 explosif (15m / 1h / 4h).
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {/* AUTONOMOUS AI BRAIN THOUGHTS & DECISION LOG */}
      <section className="rounded-xl border border-fuchsia-500/30 bg-slate-900/70 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-fuchsia-200">
            <Bot className="h-4 w-4 text-fuchsia-400" /> Cerveau IA Autonome en Direct (Maths + Actus + Décisions)
          </h3>
          {aiCycles[0] && (
            <span className="rounded-full bg-fuchsia-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-fuchsia-200">
              {aiCycles[0].brain_used} • {fmtLocalTime(aiCycles[0].run_at)}
            </span>
          )}
        </div>
        {aiCycles[0] ? (
          <div className="space-y-3 text-xs">
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <div className="font-semibold text-slate-100">Thèse du marché en direct :</div>
              <p className="mt-1 text-slate-300">{aiCycles[0].market_thesis}</p>
              <div className="mt-2 text-[11px] text-amber-300/90">
                <strong>Auto-critique :</strong> {aiCycles[0].self_critique}
              </div>
            </div>
            {(aiCycles[0].decisions ?? []).length > 0 && (
              <div className="grid gap-2 md:grid-cols-2">
                {aiCycles[0].decisions.map((d: any, i: number) => (
                  <div key={i} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-white">
                        <span
                          className={
                            d.action === "BUY"
                              ? "text-emerald-400"
                              : d.action === "SELL" || d.action === "SHORT"
                              ? "text-red-400"
                              : "text-sky-300"
                          }
                        >
                          {d.action}
                        </span>{" "}
                        {d.symbol}
                      </span>
                      <span className="text-[10px] text-slate-400">
                        conv {d.conviction_0_100}% • {d.allocation_pct}%
                      </span>
                    </div>
                    {d.hypothesis && (
                      <p className="text-[11px] text-fuchsia-200">
                        <strong>Hypothèse :</strong> {d.hypothesis}
                      </p>
                    )}
                    {d.if_confirmed && (
                      <p className="text-[11px] text-emerald-300">
                        <strong>Si confirmé :</strong> {d.if_confirmed}
                      </p>
                    )}
                    {d.invalidation && (
                      <p className="text-[11px] text-amber-300">
                        <strong>Invalidation :</strong> {d.invalidation}
                      </p>
                    )}
                    <p className="text-[11px] text-slate-300">{d.quant_reason}</p>
                    <p className="text-[10px] text-slate-500">Actu : {d.news_factor}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <p className="text-xs text-slate-500">
            Clique sur <strong>« Démarrer 100 $ Autonome »</strong> ou <strong>« Lancer l&apos;Agent 100% Autonome »</strong> pour voir l&apos;IA analyser les 32 cryptos, les maths (Hurst, Kalman, GARCH, RVOL 1h/4h, Funding) et les actus en direct.
          </p>
        )}
      </section>

      {/* ONLINE MACHINE LEARNING & MISTAKE AUDIT PANEL */}
      <section className="rounded-xl border border-sky-500/30 bg-slate-900/70 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-sky-200">
            <Activity className="h-4 w-4 text-sky-400" /> Machine Learning Auto-Apprenant &amp; Journal des Bêtises
          </h3>
          {mlSummary && (
            <div className="flex flex-wrap gap-2 text-[11px]">
              <span
                className={`rounded-full px-2.5 py-0.5 font-bold ${
                  mlSummary.promotionStatus === "ACTIVE"
                    ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                    : "bg-indigo-500/20 text-indigo-200 border border-indigo-500/40"
                }`}
              >
                {mlSummary.promotionStatus === "ACTIVE" ? "ML ACTIF (OOS Validé)" : "SHADOW (Anti-Surapprentissage)"}
              </span>
              <span className="rounded-full bg-sky-500/15 px-2.5 py-0.5 font-semibold text-sky-200">
                {mlSummary.totalRecorded} décisions archivées • {mlSummary.trainedSamples} évaluées
              </span>
              {mlSummary.oosMetrics?.brierSkillScore !== null && mlSummary.oosMetrics?.brierSkillScore !== undefined && (
                <span className="rounded-full bg-fuchsia-500/15 px-2.5 py-0.5 font-semibold text-fuchsia-200">
                  Brier Skill OOS : {mlSummary.oosMetrics.brierSkillScore >= 0 ? "+" : ""}
                  {(mlSummary.oosMetrics.brierSkillScore * 100).toFixed(1)} %
                </span>
              )}
              {mlSummary.liveAccuracyPct !== null && (
                <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-semibold text-emerald-200">
                  Précision OOS : {mlSummary.liveAccuracyPct} %
                </span>
              )}
              <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 font-semibold text-amber-200">
                {mlSummary.mistakesCount} bêtise(s) détectée(s)
              </span>
            </div>
          )}
        </div>
        {mlSummary?.promotionReason && (
          <p className="mb-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-[11px] text-slate-300">
            <strong className="text-sky-300">Gate Anti-Surapprentissage ({mlSummary.modelVersion ?? "Softmax-Ridge-v2"}) :</strong>{" "}
            {mlSummary.promotionReason}
            {mlSummary.oosMetrics?.eceOos !== null && mlSummary.oosMetrics?.eceOos !== undefined && (
              <span className="ml-2 text-slate-400">
                • ECE Calibration : {(mlSummary.oosMetrics.eceOos * 100).toFixed(1)} % • Embargo purgés : {mlSummary.oosMetrics.purgedCount ?? 0}
              </span>
            )}
          </p>
        )}
        {mlSummary ? (
          <div className="grid gap-3 md:grid-cols-2 text-xs">
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div className="mb-2 font-semibold text-slate-200">Poids appris par le modèle ML (Ridge L2)</div>
              <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                {Object.entries(mlSummary.featureWeights ?? {}).map(([k, v]: [string, any]) => (
                  <div key={k} className="flex justify-between rounded bg-slate-900 px-2 py-1">
                    <span className="text-slate-400">{k}</span>
                    <span className={Number(v) >= 0 ? "text-emerald-300" : "text-red-300"}>
                      {Number(v) >= 0 ? "+" : ""}
                      {Number(v).toFixed(2)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div className="mb-2 font-semibold text-slate-200">Bêtises &amp; Opportunités Ratées (ré-injectées à l&apos;IA)</div>
              {(mlSummary.recentMistakes ?? []).length > 0 ? (
                <div className="space-y-1.5">
                  {mlSummary.recentMistakes.map((m: any) => (
                    <div key={m.id} className="rounded border border-amber-500/20 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-100">
                      <span className="font-bold text-amber-300">[{m.mistakeType}]</span> {m.lesson}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-[11px] text-slate-500">
                  Chaque cycle enregistre toutes les décisions (BUY, SELL, HOLD, SKIP). Après 60 min, le ML évalue automatiquement les gains, pertes et opportunités ratées pour ajuster ses poids et corriger l&apos;IA.
                </p>
              )}
            </div>
          </div>
        ) : null}
      </section>

      <MascotChatOverlay
        isThinking={progress.active}
        latestOneLiner={
          aiCycles[0]?.mascot_line ||
          firstCleanSentence(aiCycles[0]?.market_thesis) ||
          "Salut ! Clique sur « Démarrer 100 $ Autonome » et je te résumerai chaque action en 1 phrase !"
        }
        cycleFeed={[...aiCycles].reverse().map((c: any) => ({
          id: String(c.id),
          text: c.mascot_line || firstCleanSentence(c.market_thesis),
          time: fmtLocalTime(c.run_at),
          tag: `${c.brain_used} • ${c.orders_executed} ordre(s)`,
        }))}
      />
    </div>
  );
}
