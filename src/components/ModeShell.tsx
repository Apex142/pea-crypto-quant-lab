"use client";

import React, { useEffect, useState } from "react";
import DashboardApp from "./DashboardApp";
import CryptoTradingApp from "./crypto/CryptoTradingApp";

import ApiAccessGate from "./ApiAccessGate";

type AppMode = "ETF" | "TRADING";

export default function ModeShell() {
  const [mode, setMode] = useState<AppMode>("ETF");

  useEffect(() => {
    const saved = typeof window !== "undefined" ? window.localStorage.getItem("app_mode") : null;
    if (saved === "ETF" || saved === "TRADING") setMode(saved);
  }, []);

  const switchMode = (m: AppMode) => {
    setMode(m);
    window.localStorage.setItem("app_mode", m);
  };

  return (
    <ApiAccessGate><div>
      <div className="sticky top-0 z-40 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 px-4 py-2 sm:px-6 lg:px-8">
          <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-xs">
            <button
              onClick={() => switchMode("ETF")}
              className={`rounded-md px-4 py-1.5 font-semibold transition ${
                mode === "ETF" ? "bg-emerald-600 text-white shadow" : "text-slate-400 hover:text-white"
              }`}
            >
              Mode ETF — PEA réel
            </button>
            <button
              onClick={() => switchMode("TRADING")}
              className={`rounded-md px-4 py-1.5 font-semibold transition ${
                mode === "TRADING" ? "bg-fuchsia-600 text-white shadow" : "text-slate-400 hover:text-white"
              }`}
            >
              Mode Trading Crypto — SIMULATION
            </button>
          </div>
          <span className="hidden text-[11px] text-slate-500 sm:block">
            {mode === "ETF"
              ? "Base invest.db • Protocole V6.2 intact"
              : "Base crypto-sim.db isolée • 0 ordre réel • 0 clé d'exchange"}
          </span>
        </div>
      </div>
      {mode === "ETF" ? <DashboardApp /> : <CryptoTradingApp />}
    </div></ApiAccessGate>
  );
}
