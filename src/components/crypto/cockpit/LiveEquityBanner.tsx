"use client";

import React from "react";
import {
  Clock,
  Pause,
  Play,
  RefreshCw,
  Rocket,
  TrendingDown,
  TrendingUp,
  Volume2,
  VolumeX,
  Zap,
} from "lucide-react";
import { BrainMode, CycleProgressState, fmtCountdown, fmtLocalTime, fmtUsd, LiveBannerAlert } from "./cockpit-utils";
import { LiveAlertBar, LiveCycleProgressBox, LivePriceTape } from "./LiveTapeAndProgress";
import { ExchangeVenueSelector } from "./ExchangeVenueSelector";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LiveEquityBannerProps {
  proj: any;
  livePrices: Record<string, number>;
  livePriceChanges: Record<string, number>;
  priceFeed: "websocket" | "rest" | "offline";
  livePositionsValueUsd: number;
  liveTotalEquityUsd: number;
  profitUsd: number;
  profitPct: number;
  liveBannerAlert: LiveBannerAlert | null;
  onDismissAlert: () => void;
  brainMode: BrainMode;
  onChangeBrain: (m: BrainMode) => void;
  aiCadenceMin: number;
  onChangeCadence: (min: number) => void;
  autoPilotOn: boolean;
  cloudConfigured: boolean;
  countdownSec: number | null;
  lastRunAtIso: string | null;
  busy: string | null;
  soundOn: boolean;
  onToggleSound: () => void;
  onToggleAutoPilot: () => void;
  onStartFresh100: () => void;
  onRunOneCycle: () => void;
  onRefreshLive: () => void;
  progress: CycleProgressState;
  msg: string | null;
  lastActions: string[];
}

export default function LiveEquityBanner(p: LiveEquityBannerProps) {
  const isUp = p.profitUsd >= 0;
  const isLiveProfit = p.profitUsd >= 0.005;
  const isLiveLoss = p.profitUsd <= -0.005;
  const cycleStatus = !p.autoPilotOn ? null
    : p.busy === "cycle" ? "Cycle IA en cours"
    : p.cloudConfigured && p.countdownSec === null ? "En attente du premier cycle cloud"
    : p.cloudConfigured && p.countdownSec === 0 ? "Échéance passée · en attente du cron"
    : p.countdownSec !== null ? `Cycle IA attendu dans ${fmtCountdown(p.countdownSec)}` : null;

  return (
    <div
      className={`rounded-2xl border p-6 transition-colors duration-500 ${
        isLiveLoss
          ? "border-red-500/50 bg-gradient-to-br from-slate-900 via-slate-900 to-red-950/35"
          : isLiveProfit
          ? "border-emerald-500/50 bg-gradient-to-br from-slate-900 via-slate-900 to-emerald-950/35"
          : "border-slate-800 bg-gradient-to-br from-slate-900 via-slate-900 to-fuchsia-950/30"
      }`}
    >
      <LivePriceTape livePrices={p.livePrices} livePriceChanges={p.livePriceChanges} />
      <LiveAlertBar alert={p.liveBannerAlert} onDismiss={p.onDismissAlert} />

      <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400">
            <span className={`inline-block h-2 w-2 rounded-full ${p.priceFeed === "websocket" ? "animate-ping bg-emerald-400" : "bg-amber-400"}`} />
            {p.priceFeed === "websocket" ? "Cours Binance en direct" : p.priceFeed === "rest" ? "Cours Binance actualisés toutes les 5 s" : "Reconnexion aux cours Binance…"}
            {cycleStatus && (
              <span className="inline-flex items-center gap-1 rounded-full border border-fuchsia-500/40 bg-fuchsia-500/15 px-2.5 py-0.5 text-[10px] font-bold text-fuchsia-200 normal-case">
                <Clock className="h-3 w-3" /> {cycleStatus}
              </span>
            )}
            {p.lastRunAtIso && <span className="normal-case">Dernier cycle terminé à {fmtLocalTime(p.lastRunAtIso)}</span>}
          </div>
          <div className="mt-2 flex flex-wrap items-baseline gap-2.5 sm:gap-4">
            <span className="text-2xl sm:text-4xl font-extrabold tracking-tight text-white">
              {p.proj ? fmtUsd(p.liveTotalEquityUsd) : "—"}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-full px-2.5 sm:px-3 py-1 text-sm sm:text-lg font-bold ${
                isUp ? "bg-emerald-500/15 text-emerald-300" : "bg-red-500/15 text-red-300"
              }`}
            >
              {isUp ? <TrendingUp className="h-5 w-5" /> : <TrendingDown className="h-5 w-5" />}
              {p.profitUsd >= 0 ? "+" : ""}
              {fmtUsd(p.profitUsd)} ({p.profitPct >= 0 ? "+" : ""}
              {p.profitPct.toFixed(2)} %)
            </span>
          </div>
          <div className="mt-2 flex flex-wrap gap-4 text-xs text-slate-400">
            <span>Départ : <strong className="text-slate-200">{p.proj ? fmtUsd(p.proj.initialVirtualEquityUsd) : "—"}</strong></span>
            <span>Cash libre : <strong className="text-slate-200">{p.proj ? fmtUsd(p.proj.cashUsd) : "—"}</strong></span>
            <span>Investi : <strong className="text-slate-200">{p.proj ? fmtUsd(p.livePositionsValueUsd) : "—"}</strong></span>
            <span>Frais simulés : <strong className="text-slate-200">{p.proj ? fmtUsd(p.proj.totalFeesUsd) : "—"}</strong></span>
          </div>
          <ExchangeVenueSelector />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select
            value={p.brainMode}
            onChange={(e) => p.onChangeBrain(e.target.value as BrainMode)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-3 text-xs font-semibold text-slate-200"
          >
            <option value="AUTO">Cerveau : Auto (Gemini, secours IA et Quant)</option>
            <option value="GEMINI">Cerveau : Gemini Cloud (auto-modèle)</option>
            <option value="CODEX">Cerveau : Codex CLI local + Quant</option>
            <option value="QUANT">Cerveau : Quant ML Adaptatif (0 quota)</option>
          </select>
          <select
            value={p.aiCadenceMin}
            onChange={(e) => p.onChangeCadence(Number(e.target.value))}
            className="rounded-xl border border-slate-700 bg-slate-950 px-2.5 py-3 text-xs font-semibold text-slate-300"
          >
            <option value={3}>IA : /3 min</option>
            <option value={5}>IA : /5 min (éco)</option>
            <option value={15}>IA : /15 min (ultra-éco)</option>
          </select>
          <button
            onClick={p.onToggleAutoPilot}
            disabled={p.busy !== null}
            className={`inline-flex items-center gap-2 rounded-xl px-5 py-3 text-sm font-bold shadow-lg transition disabled:opacity-50 ${
              p.autoPilotOn
                ? "border border-emerald-400 bg-emerald-600 text-white shadow-emerald-600/25"
                : "bg-fuchsia-600 text-white shadow-fuchsia-600/25 hover:bg-fuchsia-500"
            }`}
          >
            {p.autoPilotOn ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
            {p.busy === "cycle"
              ? "IA + Quant en délibération…"
              : p.autoPilotOn
              ? p.cloudConfigured
                ? "ACTIF H24 CLOUD (Pause)"
                : "AGENT AUTONOME ACTIF (Pause)"
              : "Lancer l'Agent 100% Autonome"}
          </button>
          <button
            onClick={p.onStartFresh100}
            disabled={p.busy !== null}
            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/50 bg-amber-500/15 px-3.5 py-3 text-xs font-bold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
          >
            <Rocket className="h-3.5 w-3.5" /> Démarrer 100 $
          </button>
          <button
            onClick={p.onRunOneCycle}
            disabled={p.busy !== null}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-3 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <Zap className="h-3.5 w-3.5 text-fuchsia-300" /> 1 Cycle
          </button>
          <button
            onClick={p.onToggleSound}
            className={`rounded-xl border p-3 transition ${
              p.soundOn ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" : "border-slate-700 bg-slate-900 text-slate-500"
            }`}
          >
            {p.soundOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
          </button>
          <button onClick={p.onRefreshLive} className="rounded-xl border border-slate-700 bg-slate-900 p-3 text-slate-300 hover:bg-slate-800">
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      <LiveCycleProgressBox progress={p.progress} msg={p.msg} lastActions={p.lastActions} />
    </div>
  );
}
