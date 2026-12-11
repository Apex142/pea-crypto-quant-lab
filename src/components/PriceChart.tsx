"use client";

import React from "react";
import {
  ResponsiveContainer,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid,
  Legend,
  ReferenceLine,
} from "recharts";

export function SignalSmaChart({
  series,
  sma200,
}: {
  series: Array<{ date: string; close: number }>;
  sma200: number | null;
}) {
  if (!series.length) {
    return (
      <div className="flex h-72 items-center justify-center rounded-xl border border-slate-800 bg-slate-900/50 text-sm text-slate-400">
        Clique sur « Synchroniser Marché & Actus » pour charger les cours réels Euronext.
      </div>
    );
  }

  const data = series.map((pt, idx) => {
    let rollingSma: number | null = null;
    if (idx >= 50) {
      const win = Math.min(200, idx + 1);
      let s = 0;
      for (let k = idx - win + 1; k <= idx; k++) s += series[k].close;
      rollingSma = Number((s / win).toFixed(2));
    }
    return {
      date: pt.date,
      close: Number(pt.close.toFixed(2)),
      sma: rollingSma ?? (sma200 ? Number(sma200.toFixed(2)) : null),
      offBand: rollingSma ? Number((rollingSma * 0.98).toFixed(2)) : null,
    };
  });

  return (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={40} />
          <YAxis domain={["auto", "auto"]} tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip
            contentStyle={{
              backgroundColor: "#0f172a",
              borderColor: "#334155",
              borderRadius: "8px",
              fontSize: "12px",
            }}
          />
          <Legend wrapperStyle={{ fontSize: "12px" }} />
          <Line type="monotone" dataKey="close" name="Signal ESE.PA (EUR)" stroke="#38bdf8" dot={false} strokeWidth={2} />
          <Line type="monotone" dataKey="sma" name="SMA 200" stroke="#f59e0b" dot={false} strokeWidth={1.8} />
          <Line
            type="monotone"
            dataKey="offBand"
            name="Seuil Sortie (-2 %)"
            stroke="#ef4444"
            strokeDasharray="4 4"
            dot={false}
            strokeWidth={1.3}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function BacktestComparisonChart({
  wpea,
  staticGlide,
  v6,
  lqq,
}: {
  wpea: Array<{ date: string; valueEur: number }>;
  staticGlide: Array<{ date: string; valueEur: number }>;
  v6: Array<{ date: string; valueEur: number }>;
  lqq: Array<{ date: string; valueEur: number }>;
}) {
  const staticMap = new Map(staticGlide.map((p) => [p.date, p.valueEur]));
  const v6Map = new Map(v6.map((p) => [p.date, p.valueEur]));
  const lqqMap = new Map(lqq.map((p) => [p.date, p.valueEur]));

  const merged = wpea.map((p) => ({
    date: p.date,
    WPEA: p.valueEur,
    Statique: staticMap.get(p.date) ?? null,
    V6_2: v6Map.get(p.date) ?? null,
    LQQ_Shadow: lqqMap.get(p.date) ?? null,
  }));

  return (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={merged} margin={{ top: 10, right: 20, left: 10, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={45} />
          <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip
            contentStyle={{
              backgroundColor: "#0f172a",
              borderColor: "#334155",
              borderRadius: "8px",
              fontSize: "12px",
            }}
          />
          <Legend wrapperStyle={{ fontSize: "12px" }} />
          <Line type="monotone" dataKey="V6_2" name="V6.2 Glidepath + SMA" stroke="#10b981" dot={false} strokeWidth={2.2} />
          <Line type="monotone" dataKey="WPEA" name="WPEA 1x (DCA)" stroke="#60a5fa" dot={false} strokeWidth={1.8} />
          <Line type="monotone" dataKey="Statique" name="Levier Statique" stroke="#f59e0b" dot={false} strokeWidth={1.5} />
          <Line
            type="monotone"
            dataKey="LQQ_Shadow"
            name="LQQ Shadow"
            stroke="#c084fc"
            strokeDasharray="3 3"
            dot={false}
            strokeWidth={1.3}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ProbabilisticFanChart({
  data,
  targetLimitPrice,
  ticker,
}: {
  data: Array<{
    date: string;
    historical: number | null;
    p10: number | null;
    p25: number | null;
    p50: number | null;
    p75: number | null;
    p90: number | null;
  }>;
  targetLimitPrice: number;
  ticker: string;
}) {
  return (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={25} />
          <YAxis domain={["auto", "auto"]} tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip
            contentStyle={{
              backgroundColor: "#0f172a",
              borderColor: "#334155",
              borderRadius: "8px",
              fontSize: "12px",
            }}
          />
          <Legend wrapperStyle={{ fontSize: "11px" }} />
          <ReferenceLine
            y={targetLimitPrice}
            stroke="#10b981"
            strokeDasharray="5 5"
            label={{ value: `Limite ${targetLimitPrice} €`, fill: "#10b981", fontSize: 11, position: "insideTopRight" }}
          />
          <Line type="monotone" dataKey="historical" name={`${ticker} (Réel)`} stroke="#38bdf8" dot={false} strokeWidth={2.2} />
          <Line type="monotone" dataKey="p90" name="P90 (Hausse haute)" stroke="#a855f7" strokeDasharray="3 3" dot={false} strokeWidth={1.2} />
          <Line type="monotone" dataKey="p75" name="P75" stroke="#818cf8" dot={false} strokeWidth={1.2} />
          <Line type="monotone" dataKey="p50" name="P50 (Médiane)" stroke="#f8fafc" dot={false} strokeWidth={1.8} />
          <Line type="monotone" dataKey="p25" name="P25" stroke="#fbbf24" dot={false} strokeWidth={1.2} />
          <Line type="monotone" dataKey="p10" name="P10 (Zone Soldes)" stroke="#ef4444" strokeDasharray="3 3" dot={false} strokeWidth={1.3} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function HorizonProjectionChart({
  initialCapitalEur,
  monthlyDepositEur,
  horizonYears,
}: {
  initialCapitalEur: number;
  monthlyDepositEur: number;
  horizonYears: number;
}) {
  const simulate = (annualRate: number, years: number) => {
    const r = annualRate / 12;
    let bal = initialCapitalEur;
    for (let m = 0; m < years * 12; m++) {
      bal = bal * (1 + r) + monthlyDepositEur;
    }
    return Math.round(bal);
  };

  const data = Array.from({ length: horizonYears + 1 }, (_, yr) => {
    const invested = Math.round(initialCapitalEur + monthlyDepositEur * 12 * yr);
    return {
      year: yr === 0 ? "Aujourd'hui" : `An ${yr}`,
      invested,
      prudent: simulate(0.04, yr),
      central: simulate(0.08, yr),
      optimiste: simulate(0.11, yr),
    };
  });

  return (
    <div className="h-72 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 20, left: 5, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="year" tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <YAxis
            tick={{ fill: "#94a3b8", fontSize: 11 }}
            tickFormatter={(v) => `${Math.round(Number(v) / 1000)}k€`}
          />
          <Tooltip
            formatter={(val) =>
              new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(
                Number(val)
              )
            }
            contentStyle={{
              backgroundColor: "#0f172a",
              borderColor: "#334155",
              borderRadius: "8px",
              fontSize: "12px",
            }}
          />
          <Legend wrapperStyle={{ fontSize: "11px" }} />
          <Line
            type="monotone"
            dataKey="optimiste"
            name="Optimiste (+11 %/an)"
            stroke="#a855f7"
            strokeDasharray="3 3"
            dot={false}
            strokeWidth={1.6}
          />
          <Line
            type="monotone"
            dataKey="central"
            name="Central historique (+8 %/an)"
            stroke="#10b981"
            dot={false}
            strokeWidth={2.5}
          />
          <Line
            type="monotone"
            dataKey="prudent"
            name="Prudent (+4 %/an)"
            stroke="#f59e0b"
            dot={false}
            strokeWidth={1.8}
          />
          <Line
            type="monotone"
            dataKey="invested"
            name="Argent versé de ta poche"
            stroke="#64748b"
            strokeDasharray="5 5"
            dot={false}
            strokeWidth={1.6}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function StrategyChoiceChart({
  initialCapitalEur,
  monthlyDepositEur,
  horizonYears,
  rates,
  accentColor,
}: {
  initialCapitalEur: number;
  monthlyDepositEur: number;
  horizonYears: number;
  rates: { prudent: number; central: number; optimiste: number };
  accentColor: string;
}) {
  const simulate = (annualRate: number, years: number) => {
    const r = annualRate / 12;
    let bal = initialCapitalEur;
    for (let m = 0; m < years * 12; m++) {
      bal = bal * (1 + r) + monthlyDepositEur;
    }
    return Math.round(bal);
  };

  const data = Array.from({ length: horizonYears + 1 }, (_, yr) => ({
    year: yr === 0 ? "Auj." : `An ${yr}`,
    invested: Math.round(initialCapitalEur + monthlyDepositEur * 12 * yr),
    prudent: simulate(rates.prudent, yr),
    central: simulate(rates.central, yr),
    optimiste: simulate(rates.optimiste, yr),
  }));

  return (
    <div className="h-52 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="year" tick={{ fill: "#94a3b8", fontSize: 10 }} />
          <YAxis
            tick={{ fill: "#94a3b8", fontSize: 10 }}
            tickFormatter={(v) => `${Math.round(Number(v) / 1000)}k€`}
            width={42}
          />
          <Tooltip
            formatter={(val) =>
              new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(
                Number(val)
              )
            }
            contentStyle={{
              backgroundColor: "#0f172a",
              borderColor: "#334155",
              borderRadius: "8px",
              fontSize: "11px",
            }}
          />
          <Legend wrapperStyle={{ fontSize: "10px" }} />
          <Line
            type="monotone"
            dataKey="optimiste"
            name={`Optimiste (+${Math.round(rates.optimiste * 100)}%/an)`}
            stroke="#c084fc"
            strokeDasharray="3 3"
            dot={false}
            strokeWidth={1.4}
          />
          <Line
            type="monotone"
            dataKey="central"
            name={`Moyenne (+${Math.round(rates.central * 100)}%/an)`}
            stroke={accentColor}
            dot={false}
            strokeWidth={2.4}
          />
          <Line
            type="monotone"
            dataKey="prudent"
            name={`Prudent (+${Math.round(rates.prudent * 100)}%/an)`}
            stroke="#f59e0b"
            dot={false}
            strokeWidth={1.5}
          />
          <Line
            type="monotone"
            dataKey="invested"
            name="Argent versé"
            stroke="#64748b"
            strokeDasharray="4 4"
            dot={false}
            strokeWidth={1.4}
          />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
