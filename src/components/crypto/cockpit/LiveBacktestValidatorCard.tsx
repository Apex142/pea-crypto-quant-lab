"use client";

import { useState } from "react";
import { ShieldCheck, RefreshCw, AlertTriangle } from "lucide-react";

interface ScenarioMetrics {
  costMultiplier: number;
  perSideCostPct: number;
  totalReturnPct: number;
  cagrPct: number;
  maxDrawdownPct: number;
  sharpeAnn: number;
  sortinoAnn: number;
  deflatedSharpeProb: number;
  bootstrapDailyLcb95Pct: number;
  tradesExecuted: number;
  profitFactor: number;
  passesInstitutionalGate: boolean;
}

interface ValidationReport {
  scopeDisclosure: string;
  benchmarkDisclosure: string;
  validationChecks: Array<{ label: string; passed: boolean }>;
  assetsTested: string[];
  totalAssetDays: number;
  startDate: string;
  endDate: string;
  totalDays: number;
  horizons: number[];
  targetAnnVolPct: number;
  survivorshipDisclosure: string;
  benchmarkEqualWeightReturnPct: number;
  benchmarkMaxDrawdownPct: number;
  normal1x: ScenarioMetrics;
  stressed2x: ScenarioMetrics;
  leaveOneOutPositiveRatio: string;
  leaveOneOut: Array<{ droppedAsset: string; stressed2xReturnPct: number; stressed2xSharpe: number; passesRobustnessGate: boolean }>;
  verdict: "VALIDATED_EDGE_2X" | "MARGINAL_EDGE_1X_ONLY" | "NO_ROBUST_EDGE";
}

export function LiveBacktestValidatorCard() {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [pfuPct, setPfuPct] = useState<number>(30);

  async function runValidation() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/crypto/validate", { cache: "no-store" });
      const data = await res.json();
      if (!res.ok || !data?.report) throw new Error(data?.error || `HTTP ${res.status}`);
      setReport(data.report);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur de validation historique");
    } finally {
      setLoading(false);
    }
  }

  const afterTax = (retPct: number) =>
    retPct > 0 ? Number((retPct * (1 - pfuPct / 100)).toFixed(2)) : retPct;

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-emerald-400" />
          <div>
            <h3 className="text-sm font-semibold text-white">
              Validation historique TSMOM quotidien · coûts 1× et 2×
            </h3>
            <p className="text-xs text-slate-400">
              TSMOM [10/30/60j] + Tampon Carver + Vol-Target 30j EWMA • Bougies clôturées t → Exécution t+1 • Leave-Sector-Out
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <label className="text-xs text-slate-400 flex items-center gap-1">
            PFU
            <select
              value={pfuPct}
              onChange={(e) => setPfuPct(Number(e.target.value))}
              className="rounded bg-slate-800 border border-slate-700 px-1.5 py-1 text-xs text-slate-200"
            >
              <option value={0}>0% (brut)</option>
              <option value={30}>30% (PFU FR)</option>
              <option value={35}>35% (prudent)</option>
            </select>
          </label>
          <button
            onClick={runValidation}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 px-3 py-1.5 text-xs font-medium text-white transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            {loading ? "Validation historique…" : "Lancer Audit 30 Cryptos"}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-950/30 p-2.5 text-xs text-rose-300 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
        </div>
      )}

      {report && (
        <div className="space-y-2.5 text-xs">
          <p className="text-amber-200">{report.scopeDisclosure}</p>
          <div className="text-slate-300">Statut : {report.verdict === "VALIDATED_EDGE_2X" ? "Critères historiques 2× validés" : report.verdict === "MARGINAL_EDGE_1X_ONLY" ? "Critères 1× uniquement — robustesse 2× incomplète" : "Avantage robuste non démontré"}</div>
          <div className="space-y-1 text-slate-400">{report.validationChecks?.map((check) => <div key={check.label}>{check.passed ? "✓" : "○"} {check.label}</div>)}</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5">
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400 mb-1">
                Benchmark Buy &amp; Hold ({report.assetsTested.length} cryptos • {report.totalAssetDays.toLocaleString("fr-FR")} j-actifs)
              </div>
              <div className={`text-lg font-bold ${report.benchmarkEqualWeightReturnPct >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                {report.benchmarkEqualWeightReturnPct > 0 ? "+" : ""}{report.benchmarkEqualWeightReturnPct}%
              </div>
              <div className="text-slate-400 mt-1">
                Max DD : <span className="text-rose-400 font-medium">{report.benchmarkMaxDrawdownPct}%</span> • {report.startDate} → {report.endDate}
              </div>
            </div>

            {[
              { title: `Stratégie 1× Coûts (VT ${report.targetAnnVolPct}%)`, m: report.normal1x },
              { title: "Stress-Test 2× Coûts (50 bps/sens)", m: report.stressed2x },
            ].map(({ title, m }) => (
              <div key={title} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                <div className="text-slate-400 mb-1">{title}</div>
                <div className={`text-lg font-bold ${m.totalReturnPct >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                  {m.totalReturnPct > 0 ? "+" : ""}{m.totalReturnPct}%{" "}
                  <span className="text-xs font-normal text-slate-400">
                    (CAGR {m.cagrPct}% • Net PFU {afterTax(m.totalReturnPct)}%)
                  </span>
                </div>
                <div className="text-slate-300 mt-1">
                  Max DD <span className="text-emerald-300 font-medium">{m.maxDrawdownPct}%</span> • Sharpe {m.sharpeAnn} • Sortino {m.sortinoAnn} • DSR {(m.deflatedSharpeProb * 100).toFixed(1)}%
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/40 px-3 py-2">
            <span className="text-slate-300">
              Robustesse Leave-SOL &amp; Leave-Sector-Out (2× coûts) :{" "}
              <strong className="text-emerald-400">{report.leaveOneOutPositiveRatio} positifs</strong>
            </span>
            <div className="flex flex-wrap gap-1.5">
              {report.leaveOneOut.map((x) => (
                <span
                  key={x.droppedAsset}
                  className={`px-2 py-0.5 rounded border ${
                    x.passesRobustnessGate
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-rose-500/30 bg-rose-500/10 text-rose-300"
                  }`}
                >
                  -{x.droppedAsset}: {x.stressed2xReturnPct > 0 ? "+" : ""}{x.stressed2xReturnPct}%
                </span>
              ))}
            </div>
          </div>

          <p className="text-[11px] text-slate-400">{report.survivorshipDisclosure}</p>
          <p className="text-[11px] text-slate-400">{report.benchmarkDisclosure}</p>
        </div>
      )}
    </div>
  );
}
