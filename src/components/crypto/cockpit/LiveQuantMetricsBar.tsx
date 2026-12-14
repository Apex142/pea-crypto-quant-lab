"use client";

import React from "react";
import { Gauge, ShieldCheck } from "lucide-react";

/* eslint-disable @typescript-eslint/no-explicit-any */
export default function LiveQuantMetricsBar({
  quantMetrics,
  metaParams,
}: {
  quantMetrics: any;
  metaParams?: any;
}) {
  if (!quantMetrics && !metaParams) return null;

  return (
    <div className="mb-3 grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-3 lg:grid-cols-6">
      {quantMetrics && (
        <>
          <div className="rounded-lg border border-slate-800 bg-slate-950/75 px-2.5 py-2">
            <div className="text-[10px] text-slate-400">Sharpe / Sortino · 15 min</div>
            <div className="font-mono font-bold text-slate-100">
              {quantMetrics.sharpeProxy ?? "—"} / {quantMetrics.sortinoProxy ?? "—"}
            </div>
            <div className="text-[9px] text-slate-500">Non annualisés · {quantMetrics.returnPeriods ?? 0} périodes{quantMetrics.missingReturnPeriods > 0 ? ` · ${quantMetrics.missingReturnPeriods} manquantes` : ""}</div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-950/75 px-2.5 py-2">
            <div className="text-[10px] text-slate-400">PF / réussite · positions clôturées</div>
            <div className="font-mono font-bold text-emerald-300">
              {quantMetrics.profitFactorNoLosses ? "∞" : quantMetrics.profitFactor ?? "—"}× • {quantMetrics.winRateRealizedPct != null ? `${quantMetrics.winRateRealizedPct}%` : "—"}
            </div>
            <div className="text-[9px] text-slate-500">{quantMetrics.closedTrades ?? 0} clôtures · frais inclus{quantMetrics.accountingComplete === false ? " · données incomplètes" : ""}</div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-950/75 px-2.5 py-2">
            <div className="text-[10px] text-slate-400">Max DD / Frais Cumulés</div>
            <div className="font-mono font-bold text-amber-300">
              {quantMetrics.maxDrawdownPct}% • {quantMetrics.feeDragPct}%
            </div>
          </div>
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-950/15 px-2.5 py-2">
            <div className="flex items-center gap-1 text-[10px] text-emerald-300">
              <ShieldCheck className="h-3 w-3" /> Signaux bloqués · hypothèses
            </div>
            <div className="font-mono font-bold text-emerald-200">
              {quantMetrics.shadowSavedCount} pertes / {quantMetrics.shadowMissedCount ?? 0} gains
            </div>
            <div className="text-[9px] text-slate-500">Sommes non pondérées : {quantMetrics.shadowSavedReturnPct}% évités / {quantMetrics.shadowMissedReturnPct ?? 0}% manqués. Hors rendement du portefeuille.</div>
          </div>
        </>
      )}
      {metaParams && (
        <div className="col-span-2 rounded-lg border border-sky-500/25 bg-sky-950/15 px-2.5 py-2">
          <div className="flex items-center gap-1 text-[10px] text-sky-300">
            <Gauge className="h-3 w-3" /> Auto-Meta-Tuner Purgé ({metaParams.tuned ? "ACTIF" : "INIT"})
          </div>
          <div className="font-mono text-[10px] font-bold text-sky-100">
            L2 Slow={metaParams.l2Slow} • L2 Fast={metaParams.l2Fast} • Demi-vie Rapide={metaParams.fastHalfLifeDays}j
            {metaParams.innerValBrier != null ? ` • Brier inner=${metaParams.innerValBrier}` : ""}
          </div>
        </div>
      )}
    </div>
  );
}
