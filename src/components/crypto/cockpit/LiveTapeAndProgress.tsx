"use client";

import React from "react";
import { Bell } from "lucide-react";
import { CycleProgressState, fmtUsd, LiveBannerAlert } from "./cockpit-utils";

export function LivePriceTape({
  livePrices,
  livePriceChanges,
}: {
  livePrices: Record<string, number>;
  livePriceChanges: Record<string, number>;
}) {
  if (Object.keys(livePrices).length === 0) return null;
  return (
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
  );
}

export function LiveAlertBar({
  alert,
  onDismiss,
}: {
  alert: LiveBannerAlert | null;
  onDismiss: () => void;
}) {
  if (!alert) return null;
  return (
    <div
      className={`mb-4 flex items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs font-bold shadow ${
        alert.tone === "gain"
          ? "border-emerald-400/60 bg-emerald-500/20 text-emerald-100"
          : alert.tone === "loss"
          ? "border-red-400/60 bg-red-500/20 text-red-100"
          : "border-fuchsia-400/60 bg-fuchsia-500/20 text-fuchsia-100"
      }`}
    >
      <span className="flex items-center gap-2">
        <Bell className="h-4 w-4 animate-bounce" />
        {alert.text}
      </span>
      <button onClick={onDismiss} className="text-[10px] opacity-75 hover:opacity-100">
        OK
      </button>
    </div>
  );
}

export function LiveCycleProgressBox({
  progress,
  msg,
  lastActions,
}: {
  progress: CycleProgressState;
  msg: string | null;
  lastActions: string[];
}) {
  return (
    <>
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
            <div className="h-full bg-gradient-to-r from-fuchsia-500 to-emerald-400 transition-all duration-300" style={{ width: `${progress.pct}%` }} />
          </div>
          <div className="max-h-36 space-y-0.5 overflow-y-auto font-mono text-[11px] text-slate-300">
            {progress.logs.map((l, i) => (
              <div key={i}>{l}</div>
            ))}
          </div>
        </div>
      )}
      {msg && <div className="mt-3 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-100">{msg}</div>}
      {lastActions.length > 0 && (
        <div className="mt-2 space-y-1 text-xs text-slate-300">
          {lastActions.map((a, i) => (
            <div key={i}>• {a}</div>
          ))}
        </div>
      )}
    </>
  );
}
