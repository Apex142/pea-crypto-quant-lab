"use client";

import React from "react";
import { Activity, Bot, Brain } from "lucide-react";
import { fmtLocalTime } from "./cockpit-utils";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LiveAiJournalAndMlProps {
  aiCycles: any[];
  mlSummary: any;
}

export default function LiveAiJournalAndMl({ aiCycles, mlSummary }: LiveAiJournalAndMlProps) {
  const latest = aiCycles[0];
  const bandit = mlSummary?.bandit;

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
          </div>
        ) : (
          <p className="text-xs text-slate-500">
            Clique sur <strong>« Démarrer 100 $ »</strong> ou <strong>« Lancer l&apos;Agent 100% Autonome »</strong> pour activer la délibération temps réel.
          </p>
        )}
      </section>

      <section className="rounded-xl border border-sky-500/30 bg-slate-900/70 p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-sky-200">
            <Activity className="h-4 w-4 text-sky-400" /> Online ML Auto-Apprenant, Bandit UCB1 &amp; Journal des Bêtises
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
                {mlSummary.totalRecorded} décisions • {mlSummary.trainedSamples} évaluées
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
                {mlSummary.mistakesCount} bêtise(s)
              </span>
            </div>
          )}
        </div>

        {mlSummary?.promotionReason && (
          <p className="mb-3 rounded-lg border border-slate-800 bg-slate-950/60 px-3 py-2 text-[11px] text-slate-300">
            <strong className="text-sky-300">Gate ({mlSummary.modelVersion ?? "Softmax-Ridge-v3"}) :</strong> {mlSummary.promotionReason}
            {mlSummary.oosMetrics?.eceOos != null && (
              <span className="ml-2 text-slate-400">
                • ECE : {(mlSummary.oosMetrics.eceOos * 100).toFixed(1)} % • Embargo purgés : {mlSummary.oosMetrics.purgedCount ?? 0}
              </span>
            )}
          </p>
        )}

        {bandit && (
          <div className="mb-3 rounded-lg border border-fuchsia-500/25 bg-fuchsia-950/20 p-3 text-[11px]">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 font-semibold text-fuchsia-200">
              <span className="flex items-center gap-1.5">
                <Brain className="h-3.5 w-3.5 text-fuchsia-400" /> Bandit Contextuel UCB1 (Temps Réel) : bras recommandé{" "}
                <span className="rounded bg-fuchsia-500/25 px-1.5 py-0.5 font-bold text-white">{bandit.recommendedArm}</span>
              </span>
              <span className="text-slate-400">Multiplicateur sizing : {bandit.sizingTilt}×</span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
              {(bandit.arms ?? []).map((a: any) => (
                <div key={a.arm} className="rounded border border-slate-800 bg-slate-950/70 px-2 py-1.5 font-mono">
                  <div className="text-[10px] font-bold text-slate-200">{a.arm}</div>
                  <div className="text-[10px] text-slate-400">
                    WR {a.discountedWinRatePct}% • {a.avgNetReturnPct >= 0 ? "+" : ""}
                    {a.avgNetReturnPct}% ({a.pulls})
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {mlSummary && (
          <div className="grid gap-3 text-xs md:grid-cols-2">
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div className="mb-2 font-semibold text-slate-200">Poids appris (Softmax-Ridge L2)</div>
              <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                {Object.entries(mlSummary.featureWeights ?? {}).map(([k, v]: [string, any]) => (
                  <div key={k} className="flex justify-between rounded bg-slate-900 px-2 py-1">
                    <span className="text-slate-400">{k}</span>
                    <span className={Number(v) >= 0 ? "text-emerald-300" : "text-red-300"}>
                      {Number(v) >= 0 ? "+" : ""}
                      {Number(v).toFixed(2)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
            <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
              <div className="mb-2 font-semibold text-slate-200">Bêtises &amp; Opportunités Ratées (ré-injectées à l&apos;IA)</div>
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
                  Chaque cycle enregistre toutes les décisions. Après maturation, le ML ajuste ses poids et le Bandit UCB1 adapte les bras en temps réel.
                </p>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
