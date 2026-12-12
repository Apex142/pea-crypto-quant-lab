"use client";

import { useEffect, useState } from "react";
import { ChevronDown, ChevronUp, Flame, Globe, MessageSquare, Newspaper, RefreshCw, TrendingUp, Users } from "lucide-react";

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
  topSocialHeadlines?: Array<{ source: string; text: string; seenAt?: string }>;
  sourcesOk: string[];
}

interface NewsItemRow {
  id: number; title: string; url: string; source: string; published_at: string; related_symbols: string; classification: string;
}
interface MacroRow {
  series_id: string; value: number; unit: string; source: string; observed_at: string;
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
  const [news, setNews] = useState<NewsItemRow[]>([]);
  const [totalNews, setTotalNews] = useState<number>(0);
  const [macros, setMacros] = useState<MacroRow[]>([]);
  const [tab, setTab] = useState<"news" | "social" | "macro">("news");
  const [expanded, setExpanded] = useState(true);
  const [loading, setLoading] = useState(false);

  async function load(refresh = false) {
    setLoading(true);
    try {
      const res = await fetch(`/api/crypto/social${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
      const data = await res.json();
      if (res.ok) {
        if (data?.snapshot) setSnap(data.snapshot);
        if (Array.isArray(data?.recentNews)) setNews(data.recentNews);
        if (typeof data?.totalNewsCount === "number") setTotalNews(data.totalNewsCount);
        if (Array.isArray(data?.macroRows)) setMacros(data.macroRows);
      }
    } catch { /* silent fallback */ } finally {
      setLoading(false);
    }
  }

  useEffect(() => { load(false); }, []);

  const badge = MOOD_STYLE[snap?.summary.moodLabel ?? "NEUTRE"] ?? MOOD_STYLE.NEUTRE;
  const socialPosts = snap?.topSocialHeadlines ?? [];

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3.5 space-y-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-wrap">
          <MessageSquare className="w-4 h-4 text-sky-400" />
          <span className="font-semibold text-white">Flux Actus, Réseaux &amp; Macro en Direct</span>
          <span className={`px-2 py-0.5 rounded-full border font-medium ${badge.cls}`}>{badge.label}</span>
          {snap && (
            <span className="text-slate-400">
              Score {(snap.summary.moodScore >= 0 ? "+" : "") + snap.summary.moodScore} • Hype {Math.round(snap.summary.hypeScore * 100)}% • {totalNews} actus en base • {socialPosts.length} posts ({snap.sourcesOk.length} sources)
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800/80 hover:bg-slate-700 px-2 py-1 text-[11px] text-slate-300"
          >
            {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            {expanded ? "Masquer flux" : "Voir flux"}
          </button>
          <button
            onClick={() => load(true)}
            disabled={loading}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-2.5 py-1 text-[11px] text-slate-200 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            {loading ? "Sync..." : "Actualiser"}
          </button>
        </div>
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
            <span className="inline-flex items-center gap-1 text-slate-400 mr-1"><Flame className="w-3.5 h-3.5 text-amber-400" /> Tendances :</span>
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

      {expanded && (
        <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5 space-y-2">
          <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800 pb-2">
            <button onClick={() => setTab("news")} className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${tab === "news" ? "bg-sky-500/20 text-sky-300 border border-sky-500/40" : "text-slate-400 hover:text-slate-200"}`}>
              <Newspaper className="w-3 h-3" /> Actus Crypto ({news.length} / {totalNews})
            </button>
            <button onClick={() => setTab("social")} className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${tab === "social" ? "bg-fuchsia-500/20 text-fuchsia-300 border border-fuchsia-500/40" : "text-slate-400 hover:text-slate-200"}`}>
              <MessageSquare className="w-3 h-3" /> Réseaux Reddit / Mastodon / HN ({socialPosts.length})
            </button>
            <button onClick={() => setTab("macro")} className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium ${tab === "macro" ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40" : "text-slate-400 hover:text-slate-200"}`}>
              <Globe className="w-3 h-3" /> Indicateurs Macro ({macros.length})
            </button>
          </div>

          <div className="max-h-56 overflow-y-auto space-y-1.5 pr-1">
            {tab === "news" && news.map((n) => (
              <a key={n.id} href={n.url} target="_blank" rel="noreferrer" className="block rounded border border-slate-800/80 bg-slate-900/60 hover:bg-slate-800/80 px-2.5 py-1.5 transition-colors">
                <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                  <span className="font-semibold text-sky-300">{n.source}{n.related_symbols ? ` • ${n.related_symbols}` : ""}</span>
                  <span>{n.published_at?.slice(0, 16).replace("T", " ")}</span>
                </div>
                <div className="text-slate-200 mt-0.5">{n.title}</div>
              </a>
            ))}
            {tab === "social" && socialPosts.map((p, idx) => (
              <div key={`${p.source}-${idx}`} className="rounded border border-slate-800/80 bg-slate-900/60 px-2.5 py-1.5">
                <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                  <span className="font-semibold text-fuchsia-300">{p.source}</span>
                  <span>{p.seenAt?.slice(11, 16) ?? ""}</span>
                </div>
                <div className="text-slate-200 mt-0.5">{p.text}</div>
              </div>
            ))}
            {tab === "macro" && (
              <div className="grid grid-cols-2 md:grid-cols-4 gap-1.5">
                {macros.map((m) => (
                  <div key={`${m.series_id}-${m.source}`} className="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5">
                    <div className="text-[10px] text-slate-400 truncate">{m.series_id}</div>
                    <div className="font-bold text-emerald-300">{Number(m.value).toLocaleString("fr-FR", { maximumFractionDigits: 3 })} {m.unit}</div>
                    <div className="text-[10px] text-slate-500">{m.source} • {m.observed_at?.slice(11, 16)}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
