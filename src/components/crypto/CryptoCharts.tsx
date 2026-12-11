"use client";

import React from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

const tooltipStyle = {
  backgroundColor: "#0f172a",
  borderColor: "#334155",
  borderRadius: "8px",
  fontSize: "12px",
};

export function MonteCarloFanChart({
  data,
  noNews,
}: {
  data: Array<{ dateLabel: string; p05: number; p25: number; p50: number; p75: number; p95: number }>;
  noNews?: Array<{ p50: number }>;
}) {
  const merged = data.map((d, i) => ({
    date: d.dateLabel,
    base: d.p05,
    band90: d.p95 - d.p05,
    p25: d.p25,
    p50: d.p50,
    p75: d.p75,
    p50SansActu: noNews?.[i]?.p50 ?? null,
  }));
  return (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <AreaChart data={merged} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={30} />
          <YAxis domain={["auto", "auto"]} tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip contentStyle={tooltipStyle} />
          <Legend wrapperStyle={{ fontSize: "12px" }} />
          <Area dataKey="base" stackId="b" stroke="none" fill="transparent" name="P05" />
          <Area dataKey="band90" stackId="b" stroke="none" fill="#a855f7" fillOpacity={0.18} name="Bande P05–P95" />
          <Line type="monotone" dataKey="p25" stroke="#c084fc" dot={false} strokeDasharray="4 4" name="P25" />
          <Line type="monotone" dataKey="p75" stroke="#c084fc" dot={false} strokeDasharray="4 4" name="P75" />
          <Line type="monotone" dataKey="p50" stroke="#f0abfc" dot={false} strokeWidth={2.2} name="P50 (avec actus)" />
          <Line type="monotone" dataKey="p50SansActu" stroke="#64748b" dot={false} strokeDasharray="2 3" name="P50 sans actus" />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  );
}

export function KalmanChart({
  series,
}: {
  series: Array<{ date: string; close: number; kalmanPrice: number }>;
}) {
  const data = series.map((p) => ({
    date: p.date,
    close: Number(p.close.toPrecision(6)),
    kalman: Number(p.kalmanPrice.toPrecision(6)),
  }));
  return (
    <div className="h-72 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 20, left: 0, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={40} />
          <YAxis domain={["auto", "auto"]} tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip contentStyle={tooltipStyle} />
          <Legend wrapperStyle={{ fontSize: "12px" }} />
          <Line type="monotone" dataKey="close" stroke="#38bdf8" dot={false} strokeWidth={1.5} name="Prix clôture ($)" />
          <Line type="monotone" dataKey="kalman" stroke="#f59e0b" dot={false} strokeWidth={2.2} name="Filtre de Kalman" />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

const ARENA_COLORS: Record<string, string> = {
  BUY_AND_HOLD: "#60a5fa",
  TREND_KALMAN_EMA: "#f59e0b",
  MEAN_REVERSION_ZSCORE_RSI: "#22d3ee",
  QUANT_SCIENCE_MULTIFACTOR: "#10b981",
  QUANT_SCIENCE_REGIME_NEWS: "#e879f9",
  ALPHA_MAX_CONVEXITY: "#e879f9",
  ALPHA_MAX_SPOT: "#10b981",
  BTC_BUY_HOLD: "#f59e0b",
  EQUAL_WEIGHT_1N: "#60a5fa",
};

export function AlphaMaxEquityChart({
  portfolios,
}: {
  portfolios: Array<{ id: string; name: string; equityCurve: Array<{ date: string; value: number }> }>;
}) {
  if (!portfolios.length) return null;
  const base = portfolios[0].equityCurve;
  const maps = portfolios.map((p) => new Map(p.equityCurve.map((pt) => [pt.date, pt.value])));
  const data = base.map((pt) => {
    const row: Record<string, string | number | null> = { date: pt.date };
    portfolios.forEach((p, i) => {
      row[p.id] = maps[i].get(pt.date) ?? null;
    });
    return row;
  });
  return (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 20, left: 10, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={45} />
          <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip contentStyle={tooltipStyle} />
          <Legend wrapperStyle={{ fontSize: "11px" }} />
          {portfolios.map((p) => (
            <Line
              key={p.id}
              type="monotone"
              dataKey={p.id}
              name={p.name}
              stroke={ARENA_COLORS[p.id] ?? "#94a3b8"}
              dot={false}
              strokeWidth={p.id === "ALPHA_MAX_CONVEXITY" ? 2.5 : 1.7}
              connectNulls
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}

export function ArenaEquityChart({
  strategies,
}: {
  strategies: Array<{ id: string; name: string; equityCurve: Array<{ date: string; valueUsd: number }> }>;
}) {
  if (!strategies.length) return null;
  const base = strategies[0].equityCurve;
  const maps = strategies.map((s) => new Map(s.equityCurve.map((p) => [p.date, p.valueUsd])));
  const data = base.map((p) => {
    const row: Record<string, string | number | null> = { date: p.date };
    strategies.forEach((s, i) => {
      row[s.id] = maps[i].get(p.date) ?? null;
    });
    return row;
  });
  return (
    <div className="h-80 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={data} margin={{ top: 10, right: 20, left: 10, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="#1e293b" />
          <XAxis dataKey="date" tick={{ fill: "#94a3b8", fontSize: 11 }} minTickGap={45} />
          <YAxis tick={{ fill: "#94a3b8", fontSize: 11 }} />
          <Tooltip contentStyle={tooltipStyle} />
          <Legend wrapperStyle={{ fontSize: "11px" }} />
          {strategies.map((s) => (
            <Line
              key={s.id}
              type="monotone"
              dataKey={s.id}
              name={s.name}
              stroke={ARENA_COLORS[s.id] ?? "#94a3b8"}
              dot={false}
              strokeWidth={s.id === "BUY_AND_HOLD" ? 1.5 : 2}
              connectNulls
            />
          ))}
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
