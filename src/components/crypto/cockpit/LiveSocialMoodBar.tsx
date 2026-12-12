"use client";

import { useEffect, useState } from "react";
import { Flame, MessageSquare, RefreshCw, TrendingUp, Users } from "lucide-react";

interface SocialSnapshot {
  observedAt: string;
  summary: {
    moodScore: number;
    hypeScore: number;
    moodLabel: "PANIQUE_EXTREME" | "PEUR" | "NEUTRE" | "OPTIMISTE" | "EUPHORIE_CROWD";
    postsAnalyzed: number;
    uniqueClusters: number;
    cohortDivergenceLog: number;
    crowdingEuphoriaFlag: boolean;
    contrarianPanicCandidate: boolean;
  };
  trendingCoins: Array<{ symbol: string; name: string; priceChg24hPct: number | null }>;
  positioning: {
    btcGlobalLsRatio: number | null;
    btcTopTraderLsRatio: number | null;
    btcTakerBuySellRatio: number | null;
    mempoolFastFeeSatVb: number | null;
  };
  sourcesOk: string[];
}

const MOOD_STYLE: Record<string, { label: string; cls: string }> = {
  PANIQUE_EXTREME: { label: "Panique Extrême", cls: "border-rose-500/40 bg-rose-500/15 text-rose-300" },
  PEUR: { label: "Peur / Prudence", cls: "border-amber-500/40 bg-amber-500/15 text-amber-300" },
  NEUTRE: { label: "Neutre", cls: "border-slate-600 bg-slate-800/70 text-slate-300" },
  OPTIMISTE: { label: "Optimiste", cls: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300" },
  EUPHORIE_CROWD: { label: "Euphorie FOMO (Sizing 0.75×)", cls: "border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-300" },
};

export function LiveSocialMoodBar() {
  const [snap, setSnap] = useState<SocialSnapshot | null>(null);
  const [loading, setLoading] = useState(false);

  async function load(refresh = false) {
    setLoading(true);
    try {
      const res = await fetch(`/api/crypto/social${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
      const data = await res.json();
      if (res.ok && data?.snapshot) setSnap(data.snapshot);
    } catch { /* silent fallback */ } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(false); }, []);

  const badge = MOOD_STYLE[snap?.summary.moodLabel ?? "NEUTRE"] ?? MOOD_STYLE.NEUTRE;

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <MessageSquare className="w-4 h-4 text-sky-400" />
          <span className="font-semibold text-white">Mood Réseaux &amp; Foule en Direct</span>
          <span className={`px-2 py-0.5 rounded-full border font-medium ${badge.cls}`}>{badge.label}</span>
          {snap && (
            <span className="text-slate-400">
              Score {(snap.summary.moodScore >= 0 ? "+" : "") + snap.summary.moodScore} • Hype {Math.round(snap.summary.hypeScore * 100)}% • {snap.summary.uniqueClusters} posts ({snap.sourcesOk.length} sources gratuites)
            </span>
          )}
        </div>
        <button
          onClick={() => load(true)}
          disabled={loading}
          className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-[11px] text-slate-200 disabled:opacity-50"
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          {loading ? "Scan réseaux..." : "Actualiser Mood"}
        </button>
      </div>

      {snap && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
          <div className="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-300">
            <span className="inline-flex items-center gap-1 text-slate-400"><Users className="w-3.5 h-3.5 text-cyan-400" /> Positionnement BTC :</span>
            <span>Foule L/S <strong className="text-white">{snap.positioning.btcGlobalLsRatio ?? "—"}×</strong></span>
            <span>Top Traders <strong className="text-emerald-300">{snap.positioning.btcTopTraderLsRatio ?? "—"}×</strong></span>
            <span>Taker B/S <strong className="text-sky-300">{snap.positioning.btcTakerBuySellRatio ?? "—"}×</strong></span>
            {snap.positioning.mempoolFastFeeSatVb !== null && (
              <span className="text-slate-400">Mempool {snap.positioning.mempoolFastFeeSatVb} sat/vB</span>
            )}
          </div>

          <div className="rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 text-slate-400 mr-1">
              <Flame className="w-3.5 h-3.5 text-amber-400" /> Tendances Retail :
            </span>
            {snap.trendingCoins.slice(0, 6).map((c) => (
              <span key={c.symbol} className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[11px] text-slate-200">
                <TrendingUp className="w-2.5 h-2.5 text-amber-400" /> {c.symbol}
                {c.priceChg24hPct !== null && (
                  <span className={c.priceChg24hPct >= 0 ? "text-emerald-400" : "text-rose-400"}>
                    {c.priceChg24hPct >= 0 ? "+" : ""}{c.priceChg24hPct}%
                  </span>
                )}
              </span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
