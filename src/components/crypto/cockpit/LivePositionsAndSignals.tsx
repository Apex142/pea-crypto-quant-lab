"use client";

import React from "react";
import { Flame } from "lucide-react";
import type { PaperPortfolioProjection } from "@/lib/crypto/execution/paper-engine";
import { fmtUsd } from "./cockpit-utils";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LivePositionsAndSignalsProps {
  livePositions: PaperPortfolioProjection["positions"];
  signals: any[];
  onOpenAsset: (assetKey: string) => void;
}

export default function LivePositionsAndSignals({
  livePositions,
  signals,
  onOpenAsset,
}: LivePositionsAndSignalsProps) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <section className="min-w-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
        <h3 className="mb-3 text-sm font-semibold text-slate-100">
          Positions Ouvertes en Direct ({livePositions.length} / 5 max)
        </h3>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-xs">
            <thead className="text-slate-500">
              <tr>
                <th className="py-1.5 text-left">Crypto</th>
                <th className="text-right">Entrée</th>
                <th scope="col" className="whitespace-nowrap px-2 text-right" title="Montant à l’entrée de la quantité encore ouverte, hors frais">
                  Montant engagé
                </th>
                <th className="text-right">Prix Live</th>
                <th className="text-right">Profit Live</th>
                <th className="text-right">Stop Suiveur 4h</th>
              </tr>
            </thead>
            <tbody>
              {livePositions.map((p) => (
                <tr
                  key={p.assetKey}
                  onClick={() => onOpenAsset(p.assetKey)}
                  className="cursor-pointer border-t border-slate-800/70 hover:bg-slate-800/40"
                >
                  <td className="whitespace-nowrap py-2 font-bold text-white">
                    <span
                      className={`mr-1.5 rounded px-1.5 py-0.5 text-[9px] font-extrabold ${
                        p.direction === "SHORT" ? "bg-red-500/20 text-red-300" : "bg-emerald-500/20 text-emerald-300"
                      }`}
                    >
                      {p.direction ?? "LONG"}
                    </span>
                    {p.symbol} <span className="font-normal text-slate-400">({p.weightPct} %)</span>
                  </td>
                  <td className="whitespace-nowrap text-right text-slate-400">{fmtUsd(p.avgEntryPriceUsd)}</td>
                  <td className="whitespace-nowrap px-2 text-right font-semibold tabular-nums text-slate-100">
                    {fmtUsd(p.costBasisUsd ?? p.qty * p.avgEntryPriceUsd)}
                  </td>
                  <td className="whitespace-nowrap text-right text-slate-100">{fmtUsd(p.lastPriceUsd)}</td>
                  <td className={`whitespace-nowrap text-right font-bold ${p.unrealizedPnlUsd >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                    {p.unrealizedPnlUsd >= 0 ? "+" : ""}
                    {fmtUsd(p.unrealizedPnlUsd)} ({p.unrealizedPnlPct >= 0 ? "+" : ""}
                    {p.unrealizedPnlPct} %)
                  </td>
                  <td className="whitespace-nowrap text-right text-amber-300">{p.stopLossUsd ? fmtUsd(p.stopLossUsd) : "—"}</td>
                </tr>
              ))}
              {livePositions.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500">
                    100 % en cash virtuel. L&apos;Agent Autonome surveille les cassures 4h, pullbacks VWAP/RSI et opportunités SHORT 1×.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="min-w-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 sm:p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-100">
          <Flame className="h-4 w-4 shrink-0 text-fuchsia-400" /> Scanner Intraday Live 15m / 1h / 4h (Long &amp; Short)
        </h3>
        <div className="max-h-64 overflow-x-auto overflow-y-auto">
          <table className="w-full min-w-[460px] text-xs">
            <thead className="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th className="py-1.5 text-left">Crypto</th>
                <th className="text-right">24h</th>
                <th className="text-right">RVOL / RSI15m</th>
                <th className="text-right">L / S</th>
                <th className="pl-2 text-left">Signal 15m/4h</th>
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
                    Clique « 1 Cycle » ou « Lancer l&apos;Agent 100% Autonome » pour analyser le Top 10 intraday (15m / 1h / 4h).
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
