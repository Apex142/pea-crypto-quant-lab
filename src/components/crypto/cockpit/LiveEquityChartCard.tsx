"use client";

import React, { useMemo, useState } from "react";
import { Activity, CheckCircle2, ShieldCheck, ZoomIn } from "lucide-react";
import { Area, AreaChart, Brush, CartesianGrid, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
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

type TimeframeKey = "1H" | "6H" | "24H" | "7J" | "30J" | "TOUT";
type ChartMode = "EQUITY" | "PCT" | "DRAWDOWN";

const TF_MS: Record<Exclude<TimeframeKey, "TOUT">, number> = {
  "1H": 3_600_000,
  "6H": 6 * 3_600_000,
  "24H": 24 * 3_600_000,
  "7J": 7 * 86_400_000,
  "30J": 30 * 86_400_000,
};

export default function LiveEquityChartCard({
  chartData, initialVirtualEquityUsd, openPositionsCount, wsConnected, profitUsd, profitPct, tracker,
}: LiveEquityChartCardProps) {
  const [tf, setTf] = useState<TimeframeKey>("TOUT");
  const [mode, setMode] = useState<ChartMode>("EQUITY");
  const [showZoom, setShowZoom] = useState(false);

  const { series, periodDeltaUsd, periodDeltaPct, hiEq, loEq, maxDdPct } = useMemo(() => {
    const nowMs = chartData[chartData.length - 1]?.ts ?? Date.now();
    const cutoff = tf === "TOUT" ? 0 : nowMs - TF_MS[tf];
    const raw = tf === "TOUT" ? chartData : chartData.filter((p) => (p.ts ?? nowMs) >= cutoff);
    const pts = raw.length >= 2 ? raw : chartData.slice(-Math.min(20, chartData.length));
    const startEq = pts[0]?.equity ?? initialVirtualEquityUsd ?? 100;
    let peak = startEq;
    let hi = -Infinity; let lo = Infinity; let maxDd = 0;

    const mapped = pts.map((p) => {
      if (p.equity > peak) peak = p.equity;
      if (p.equity > hi) hi = p.equity;
      if (p.equity < lo) lo = p.equity;
      const dd = peak > 0 ? ((p.equity - peak) / peak) * 100 : 0;
      if (dd < maxDd) maxDd = dd;
      const pct = startEq > 0 ? ((p.equity - startEq) / startEq) * 100 : 0;
      return {
        label: tf === "7J" || tf === "30J" || tf === "TOUT" ? (p.dateLabel ?? p.time) : p.time,
        equity: Number(p.equity.toFixed(3)),
        pct: Number(pct.toFixed(2)),
        drawdown: Number(dd.toFixed(2)),
      };
    });
    const endEq = pts[pts.length - 1]?.equity ?? startEq;
    return {
      series: mapped,
      periodDeltaUsd: endEq - startEq,
      periodDeltaPct: startEq > 0 ? ((endEq - startEq) / startEq) * 100 : 0,
      hiEq: Number.isFinite(hi) ? hi : startEq,
      loEq: Number.isFinite(lo) ? lo : startEq,
      maxDdPct: maxDd,
    };
  }, [chartData, tf, initialVirtualEquityUsd]);

  const isLoss = mode === "DRAWDOWN" ? true : (tf === "TOUT" ? profitUsd : periodDeltaUsd) < -0.005;
  const chartColor = mode === "DRAWDOWN" ? "#f97316" : isLoss ? "#ef4444" : "#10b981";
  const dataKey = mode === "EQUITY" ? "equity" : mode === "PCT" ? "pct" : "drawdown";
  const lastTickTime = chartData[chartData.length - 1]?.time ?? "—";

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <section className={`min-w-0 rounded-xl border p-3 sm:p-4 transition-colors duration-300 lg:col-span-2 ${isLoss && mode !== "DRAWDOWN" ? "border-red-500/40 bg-red-950/10" : "border-slate-800 bg-slate-900/60"}`}>
        <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Activity className={`h-4 w-4 ${isLoss ? "text-red-400" : "text-emerald-400"}`} />
            <h3 className="text-sm font-semibold text-slate-100">Courbe du Capital Interactive</h3>
            <span className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-950/80 px-2 py-0.5 text-[10px] text-slate-300">
              <span className={`inline-block h-1.5 w-1.5 rounded-full ${wsConnected ? "animate-pulse bg-emerald-400" : "bg-amber-400"}`} />
              {openPositionsCount > 0 ? `${openPositionsCount} pos.` : "100 % cash"} • {lastTickTime}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1">
            {(["1H", "6H", "24H", "7J", "30J", "TOUT"] as TimeframeKey[]).map((k) => (
              <button key={k} onClick={() => setTf(k)} className={`rounded px-2 py-0.5 text-[10px] font-semibold border transition-colors ${tf === k ? "border-sky-400/60 bg-sky-500/20 text-sky-200" : "border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200"}`}>
                {k}
              </button>
            ))}
          </div>
        </div>

        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-3 text-slate-300">
            <span>Période ({tf}) : <strong className={periodDeltaUsd >= 0 ? "text-emerald-300" : "text-red-300"}>{periodDeltaUsd >= 0 ? "+" : ""}{periodDeltaUsd.toFixed(2)} $ ({periodDeltaPct >= 0 ? "+" : ""}{periodDeltaPct.toFixed(2)} %)</strong></span>
            <span className="text-slate-400">Pic <strong className="text-slate-200">{hiEq.toFixed(2)} $</strong></span>
            <span className="text-slate-400">Creux <strong className="text-slate-200">{loEq.toFixed(2)} $</strong></span>
            <span className="text-slate-400">DD Max <strong className="text-amber-300">{maxDdPct.toFixed(2)} %</strong></span>
          </div>
          <div className="flex items-center gap-1">
            {(["EQUITY", "PCT", "DRAWDOWN"] as ChartMode[]).map((m) => (
              <button key={m} onClick={() => setMode(m)} className={`rounded px-2 py-0.5 text-[10px] border ${mode === m ? "border-fuchsia-400/50 bg-fuchsia-500/20 text-fuchsia-200" : "border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200"}`}>
                {m === "EQUITY" ? "$ Capital" : m === "PCT" ? "% Perf" : "Drawdown"}
              </button>
            ))}
            <button onClick={() => setShowZoom((z) => !z)} className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] border ${showZoom ? "border-emerald-400/50 bg-emerald-500/20 text-emerald-200" : "border-slate-800 bg-slate-950/60 text-slate-400 hover:text-slate-200"}`}>
              <ZoomIn className="h-3 w-3" /> Zoom
            </button>
          </div>
        </div>

        {series.length >= 2 ? (
          <div className={showZoom ? "h-72 w-full" : "h-60 w-full"}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={series}>
                <defs>
                  <linearGradient id="liveEqGrad" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={chartColor} stopOpacity={0.42} />
                    <stop offset="95%" stopColor={chartColor} stopOpacity={0.02} />
                  </linearGradient>
                </defs>
                <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
                <XAxis dataKey="label" tick={{ fill: "#94a3b8", fontSize: 10 }} minTickGap={28} />
                <YAxis
                  domain={mode === "EQUITY" ? ["dataMin - 0.15", "dataMax + 0.15"] : ["auto", "auto"]}
                  tickFormatter={(v) => mode === "EQUITY" ? `${Number(v).toFixed(2)}$` : `${Number(v).toFixed(1)}%`}
                  tick={{ fill: "#94a3b8", fontSize: 10 }}
                  width={54}
                />
                <Tooltip
                  contentStyle={{ backgroundColor: "#0f172a", borderColor: "#334155", borderRadius: "8px", fontSize: "12px" }}
                  formatter={(v: unknown) => [
                    mode === "EQUITY" ? `${Number(v).toFixed(3)} $` : `${Number(v) >= 0 ? "+" : ""}${Number(v).toFixed(2)} %`,
                    mode === "EQUITY" ? "Capital Virtuel" : mode === "PCT" ? `Perf (${tf})` : "Drawdown",
                  ]}
                />
                {mode === "EQUITY" && initialVirtualEquityUsd !== undefined && (
                  <ReferenceLine y={initialVirtualEquityUsd} stroke="#64748b" strokeDasharray="4 4" label={{ value: `Départ ${initialVirtualEquityUsd}$`, fill: "#94a3b8", fontSize: 10, position: "insideTopRight" }} />
                )}
                {mode !== "EQUITY" && <ReferenceLine y={0} stroke="#64748b" strokeDasharray="4 4" />}
                <Area type="monotone" dataKey={dataKey} stroke={chartColor} fill="url(#liveEqGrad)" strokeWidth={2.2} isAnimationActive={false} />
                {showZoom && <Brush dataKey="label" height={22} stroke="#38bdf8" fill="#0f172a" />}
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
          {tracker && <span className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[11px] font-bold text-sky-300">Jour {tracker.daysElapsed} / {tracker.targetDays}</span>}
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
                const detail = isProfitCheck ? `${profitUsd >= 0 ? "+" : ""}${profitUsd.toFixed(2)} $ (${profitPct >= 0 ? "+" : ""}${profitPct.toFixed(2)} %)` : c.detail;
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
              Statut : <strong className={tracker.verdict === "VALIDATION_SIMULATION_OK" ? "text-emerald-300" : "text-amber-300"}>
                {tracker.verdictReason || (tracker.verdict === "VALIDATION_SIMULATION_OK" ? "OBSERVATION SIMULÉE VALIDÉE — revue de stratégie requise" : tracker.verdict === "AJUSTEMENT_REQUIS" ? "AJUSTEMENT REQUIS" : "EN COURS DE VALIDATION LIVE (30 jours)")}
              </strong>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
