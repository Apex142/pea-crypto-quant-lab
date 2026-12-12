"use client";

import React from "react";
import { Activity, CheckCircle2, ShieldCheck } from "lucide-react";
import { Area, AreaChart, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { LiveChartTick } from "./cockpit-utils";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LiveEquityChartCardProps {
  chartData: LiveChartTick[];
  initialVirtualEquityUsd?: number;
  openPositionsCount: number;
  wsConnected: boolean;
  profitUsd: number;
  profitPct: number;
  tracker: any;
}

export default function LiveEquityChartCard({
  chartData,
  initialVirtualEquityUsd,
  openPositionsCount,
  wsConnected,
  profitUsd,
  profitPct,
  tracker,
}: LiveEquityChartCardProps) {
  const isLiveProfit = profitUsd >= 0.005;
  const isLiveLoss = profitUsd <= -0.005;
  const chartColor = isLiveLoss ? "#ef4444" : "#10b981";
  const lastTickTime = chartData[chartData.length - 1]?.time ?? "—";

  return (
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
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-700 bg-slate-950/80 px-2.5 py-0.5 text-[10px] font-semibold text-slate-300">
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${wsConnected ? "animate-pulse bg-emerald-400" : "bg-amber-400"}`} />
              {openPositionsCount > 0
                ? `${openPositionsCount} pos. live • maj ${lastTickTime}`
                : `100 % cash • heartbeat ${lastTickTime}`}
            </span>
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
                <YAxis
                  domain={["dataMin - 0.15", "dataMax + 0.15"]}
                  tickFormatter={(v) => Number(v).toFixed(2)}
                  tick={{ fill: "#94a3b8", fontSize: 11 }}
                />
                <Tooltip
                  contentStyle={{ backgroundColor: "#0f172a", borderColor: "#334155", borderRadius: "8px", fontSize: "12px" }}
                  formatter={(v: unknown) => [`${Number(v).toFixed(3)} $`, "Capital Virtuel"]}
                />
                {initialVirtualEquityUsd !== undefined && (
                  <ReferenceLine
                    y={initialVirtualEquityUsd}
                    stroke="#64748b"
                    strokeDasharray="4 4"
                    label={{ value: `Départ ${initialVirtualEquityUsd}$`, fill: "#94a3b8", fontSize: 10, position: "insideTopRight" }}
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
            Clique sur « Démarrer 100 $ » : la courbe se trace en direct à la seconde (vert en gain, rouge en perte).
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
  );
}
