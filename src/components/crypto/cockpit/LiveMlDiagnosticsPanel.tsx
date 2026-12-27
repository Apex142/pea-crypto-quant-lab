"use client";

import React from "react";
import { Activity, Brain, ShieldAlert } from "lucide-react";
import LiveQuantMetricsBar from "./LiveQuantMetricsBar";

/* eslint-disable @typescript-eslint/no-explicit-any */
export default function LiveMlDiagnosticsPanel({ mlSummary, quantMetrics }: { mlSummary: any; quantMetrics?: any }) {
  const bandit = mlSummary?.bandit;
  const ensemble = mlSummary?.ensemble;
  const drift = mlSummary?.drift;

  return (
    <section className="rounded-xl border border-sky-500/30 bg-slate-900/70 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-sky-200">
          <Activity className="h-4 w-4 text-sky-400" /> Apprentissage et rejeu des décisions
        </h3>
        {mlSummary && (
          <div className="flex flex-wrap gap-2 text-[11px]">
            <span
              className={`rounded-full px-2.5 py-0.5 font-bold ${
                mlSummary.promotionStatus === "ACTIVE"
                  ? "border border-emerald-500/40 bg-emerald-500/20 text-emerald-300"
                  : "border border-indigo-500/40 bg-indigo-500/20 text-indigo-200"
              }`}
            >
              {mlSummary.promotionStatus === "ACTIVE" ? "ML ACTIF (OOS Validé)" : "SHADOW (Anti-Surapprentissage)"}
            </span>
            <span className="rounded-full bg-sky-500/15 px-2.5 py-0.5 font-semibold text-sky-200">
              {mlSummary.replayProgress
                ? `${mlSummary.replayProgress.replayed} rejouées · ${mlSummary.trainedSamples} utilisées par le modèle`
                : `${mlSummary.totalRecorded} décisions · ${mlSummary.trainedSamples} évaluées`}
            </span>
            {mlSummary.oosMetrics?.brierSkillScore != null && (
              <span className="rounded-full bg-fuchsia-500/15 px-2.5 py-0.5 font-semibold text-fuchsia-200">
                Brier Skill OOS : {mlSummary.oosMetrics.brierSkillScore >= 0 ? "+" : ""}
                {(mlSummary.oosMetrics.brierSkillScore * 100).toFixed(1)} %
              </span>
            )}
            {mlSummary.liveAccuracyPct != null && (
              <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 font-semibold text-emerald-200">
                Précision OOS : {mlSummary.liveAccuracyPct} %
              </span>
            )}
            <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 font-semibold text-amber-200">
              {mlSummary.mistakesCount} leçon(s) récente(s)
            </span>
          </div>
        )}
      </div>

      <LiveQuantMetricsBar quantMetrics={quantMetrics} metaParams={mlSummary?.metaParams} />
      {mlSummary?.replayProgress && (
        <p className="mb-3 text-[11px] text-slate-400">
          Rejeu sur 4 h (240 min) après la décision, avec stop initial et coûts estimés (labels 4 h isolés).
          {" "}{mlSummary.replayProgress.pending} en attente · {mlSummary.replayProgress.expired} expirées.
        </p>
      )}

      {mlSummary?.promotionReason && (
        <p className="mb-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-[11px] text-slate-300">
          <strong className="text-sky-300">Gate ({mlSummary.modelVersion ?? "DualHead-Hedge-v4"}) :</strong> {mlSummary.promotionReason}
          {mlSummary.oosMetrics?.eceOos != null && (
            <span className="ml-2 text-slate-400">
              • ECE : {(mlSummary.oosMetrics.eceOos * 100).toFixed(1)} % • Embargo purgés : {mlSummary.oosMetrics.purgedCount ?? 0}
              {" "}• Trades éco OOS : {mlSummary.oosMetrics.economicTradeSamples ?? 0}
              {mlSummary.oosMetrics.opportunityNetReturnLcb90Pct != null ? ` (LCB90 ${mlSummary.oosMetrics.opportunityNetReturnLcb90Pct >= 0 ? "+" : ""}${mlSummary.oosMetrics.opportunityNetReturnLcb90Pct.toFixed(2)} %)` : ""}
            </span>
          )}
        </p>
      )}

      {(ensemble || drift) && (
        <div className="mb-3 grid gap-2 text-[11px] sm:grid-cols-2">
          {ensemble && (
            <div className="rounded-lg border border-indigo-500/25 bg-indigo-950/20 px-3 py-2 text-indigo-100">
              <div className="font-semibold text-indigo-300">Hedge Ensemble Bi-Vitesse (Slow 14j / Fast 3j)</div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-300">
                Expert Lent 14j : {Math.round(ensemble.slowWeight * 100)} % • Expert Rapide 3j : {Math.round(ensemble.fastWeight * 100)} % ({ensemble.timestampBucketsEvaluated} blocs)
              </div>
            </div>
          )}
          {drift && (
            <div
              className={`rounded-lg border px-3 py-2 ${
                drift.status === "DRIFT_ALERT"
                  ? "border-amber-500/40 bg-amber-950/25 text-amber-100"
                  : "border-emerald-500/25 bg-emerald-950/15 text-emerald-100"
              }`}
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <ShieldAlert className="h-3.5 w-3.5" />
                Drift Page-Hinkley : {drift.status} (risque {drift.riskDampener}×)
              </div>
              <div className="mt-0.5 text-[10px] text-slate-300">{drift.detail}</div>
            </div>
          )}
        </div>
      )}

      {bandit && (
        <div className="mb-3 rounded-lg border border-fuchsia-500/25 bg-fuchsia-950/20 p-3 text-[11px]">
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 font-semibold text-fuchsia-200">
            <span className="flex items-center gap-1.5">
              <Brain className="h-3.5 w-3.5 text-fuchsia-400" /> Bandit Économique UCB1 (Sortino) : bras{" "}
              <span className="rounded bg-fuchsia-500/25 px-1.5 py-0.5 font-bold text-white">{bandit.recommendedArm}</span>
            </span>
            <span className="text-slate-400">Sizing Tilt : {bandit.sizingTilt}×</span>
          </div>
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {(bandit.arms ?? []).map((a: any) => (
              <div key={a.arm} className="rounded border border-slate-800 bg-slate-950/70 px-2 py-1.5 font-mono">
                <div className="text-[10px] font-bold text-slate-200">{a.arm}</div>
                <div className="text-[10px] text-slate-400">
                  U={a.economicUtility != null ? (a.economicUtility >= 0 ? "+" : "") + a.economicUtility : "—"} • WR {a.discountedWinRatePct}% ({a.pulls})
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {mlSummary && (
        <div className="grid gap-3 text-xs md:grid-cols-2">
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <div className="mb-2 font-semibold text-slate-200">Poids appris (Hedge Softmax-Ridge L2 — 17 features)</div>
            <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
              {Object.entries(mlSummary.featureWeights ?? {}).map(([k, v]: [string, any]) => (
                <div key={k} className="flex justify-between rounded bg-slate-900 px-2 py-1">
                  <span className="truncate text-slate-400">{k}</span>
                  <span className={Number(v) >= 0 ? "text-emerald-300" : "text-red-300"}>
                    {Number(v) >= 0 ? "+" : ""}
                    {Number(v).toFixed(2)}
                  </span>
                </div>
              ))}
            </div>
          </div>
          <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <div className="mb-2 font-semibold text-slate-200">Erreurs et occasions à examiner</div>
            {(mlSummary.recentMistakes ?? []).length > 0 ? (
              <div className="space-y-1.5">
                {mlSummary.recentMistakes.map((m: any) => (
                  <div key={m.id} className="rounded border border-amber-500/20 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-100">
                    <span className="font-bold text-amber-300">[{m.mistakeType}]</span> {m.lesson}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-[11px] text-slate-500">
                Les leçons apparaissent quand le rejeu met en évidence un signal ignoré, un filtre coûteux ou une décision défavorable.
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
