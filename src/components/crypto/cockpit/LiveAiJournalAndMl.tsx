"use client";

import React from "react";
import { Bot } from "lucide-react";
import { fmtLocalTime } from "./cockpit-utils";
import LiveMlDiagnosticsPanel from "./LiveMlDiagnosticsPanel";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LiveAiJournalAndMlProps {
  aiCycles: any[];
  mlSummary: any;
  quantMetrics?: any;
}

export default function LiveAiJournalAndMl({ aiCycles, mlSummary, quantMetrics }: LiveAiJournalAndMlProps) {
  const latest = aiCycles[0];

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-fuchsia-500/30 bg-slate-900/70 p-4">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-fuchsia-200">
            <Bot className="h-4 w-4 text-fuchsia-400" /> Cerveau IA Autonome en Direct (Maths + Actus + Décisions)
          </h3>
          {latest && (
            <span className="rounded-full bg-fuchsia-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-fuchsia-200">
              {latest.brain_used} • {fmtLocalTime(latest.run_at)}
            </span>
          )}
        </div>
        {latest ? (
          <div className="space-y-3 text-xs">
            <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
              <div className="font-semibold text-slate-100">Thèse du marché en direct :</div>
              <p className="mt-1 text-slate-300">{latest.market_thesis}</p>
              <div className="mt-2 text-[11px] text-amber-300/90">
                <strong>Auto-critique :</strong> {latest.self_critique}
              </div>
            </div>
            {(latest.decisions ?? []).length > 0 && (
              <div className="grid gap-2 md:grid-cols-2">
                {latest.decisions.map((d: any, i: number) => (
                  <div key={i} className="space-y-1.5 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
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
            {(latest.actions ?? []).length > 0 && (
              <details className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-slate-300">
                <summary className="cursor-pointer font-semibold">Exécution et contrôles du cycle</summary>
                <ul className="mt-2 space-y-1">
                  {latest.actions.map((action: string, index: number) => <li key={index}>{action}</li>)}
                </ul>
              </details>
            )}
          </div>
        ) : (
          <p className="text-xs text-slate-500">
            Clique sur <strong>« Démarrer 100 $ »</strong> ou <strong>« Lancer l&apos;Agent 100% Autonome »</strong> pour activer la délibération temps réel.
          </p>
        )}
      </section>

      <LiveMlDiagnosticsPanel mlSummary={mlSummary} quantMetrics={quantMetrics} />
    </div>
  );
}
