"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Atom,
  Bot,
  Flame,
  FlaskConical,
  Newspaper,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Swords,
  Trash2,
  Wallet,
  Zap,
} from "lucide-react";
import { AlphaMaxEquityChart, ArenaEquityChart, KalmanChart, MonteCarloFanChart } from "./CryptoCharts";
import LiveProfitCockpit from "./LiveProfitCockpit";
import { PAPER_DEFAULT_HALF_SPREAD_BPS, PAPER_MIN_ENTRY_USD, PAPER_TAKER_FEE_BPS } from "@/lib/crypto/execution/paper-order-policy";

type TabId = "live" | "alphamax" | "market" | "lab" | "arena" | "paper" | "news";

interface WatchItem {
  assetKey: string;
  symbol: string;
  name: string;
  coingeckoId: string | null;
  binanceSymbol: string | null;
  yahooSymbol: string | null;
  marketCapRank: number | null;
  lastPriceUsd: number | null;
  priceChange24hPct: number | null;
  volume24hUsd: number | null;
  marketCapUsd?: number | null;
  barsCount?: number;
}

interface CryptoState {
  mode: string;
  config: Record<string, string>;
  watchlist: WatchItem[];
  macro: Array<{ seriesId: string; observedAt: string; value: number; unit: string; source: string }>;
  quality: Array<{ source: string; status: string; last_success_at: string | null; last_error: string | null; records_count: number }>;
  news: Array<{
    id: number;
    url: string;
    title: string;
    source: string;
    publishedAt: string;
    summary: string;
    relatedSymbols: string;
    classification: string;
    sentimentScore: number | null;
  }>;
  paper: {
    cashUsd: number;
    initialVirtualEquityUsd: number;
    totalFeesUsd: number;
    realizedPnlUsd: number;
    positionsValueUsd: number;
    totalEquityUsd: number;
    unrealizedPnlUsd: number;
    drawdownFromInitialPct: number;
    drawdownPauseActive: boolean;
    invariantBalanced: boolean;
    positions: Array<{
      assetKey: string;
      symbol: string;
      qty: number;
      avgEntryPriceUsd: number;
      lastPriceUsd: number;
      marketValueUsd: number;
      unrealizedPnlUsd: number;
      unrealizedPnlPct: number;
      weightPct: number;
      stopLossUsd: number | null;
      takeProfitUsd: number | null;
    }>;
  };
  orders: Array<{
    id: number;
    symbol: string;
    side: string;
    order_type: string;
    status: string;
    requested_notional_usd: number;
    executed_price_usd: number | null;
    fee_usd: number;
    slippage_bps: number;
    regime_at_entry: string | null;
    emotional_tag: string;
    created_at: string;
  }>;
  latestAi: {
    asset_key: string;
    model_name: string;
    created_at: string;
    parsed: {
      regime_probabilities: Record<string, number>;
      news_classification: Array<{ title: string; classification: string; sentiment: number; hypothesis: string }>;
      shock: { direction: string; magnitude0To1: number; confidence0To1: number; ttlHours: number };
      risk_flags: string[];
      beginner_explanation: string[];
      abstain: boolean;
      advisory_summary: string;
    } | null;
  } | null;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Analysis = any;

const fmtUsd = (v: number | null | undefined, digits = 2) =>
  v === null || v === undefined || !Number.isFinite(v)
    ? "—"
    : new Intl.NumberFormat("fr-FR", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: Math.abs(v) < 1 ? 6 : digits,
      }).format(v);

const fmtPct = (v: number | null | undefined, digits = 2) =>
  v === null || v === undefined || !Number.isFinite(v) ? "—" : `${v >= 0 ? "+" : ""}${v.toFixed(digits)} %`;

const fmtBig = (v: number | null | undefined) => {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)} Md$`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)} M$`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)} k$`;
  return `${v.toFixed(0)} $`;
};

const REGIME_LABELS: Record<string, { label: string; cls: string }> = {
  BULL_TREND: { label: "Tendance Haussière", cls: "border-emerald-500/40 bg-emerald-500/10 text-emerald-300" },
  MEAN_REVERT: { label: "Retour à la Moyenne", cls: "border-cyan-500/40 bg-cyan-500/10 text-cyan-300" },
  HIGH_VOL_CRASH: { label: "Stress / Krach", cls: "border-red-500/40 bg-red-500/10 text-red-300" },
  ACCUMULATION: { label: "Accumulation", cls: "border-amber-500/40 bg-amber-500/10 text-amber-300" },
};

function Card({ title, icon, children, right }: { title: string; icon?: React.ReactNode; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/60 p-4">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-slate-100">
          {icon}
          {title}
        </h3>
        {right}
      </div>
      {children}
    </section>
  );
}

function Metric({ label, value, hint, tone }: { label: string; value: string; hint?: string; tone?: "good" | "bad" | "neutral" }) {
  const toneCls = tone === "good" ? "text-emerald-300" : tone === "bad" ? "text-red-300" : "text-slate-100";
  return (
    <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
      <div className="text-[11px] uppercase tracking-wide text-slate-500">{label}</div>
      <div className={`mt-1 text-lg font-semibold ${toneCls}`}>{value}</div>
      {hint && <div className="mt-1 text-[11px] leading-snug text-slate-400">{hint}</div>}
    </div>
  );
}

export default function CryptoTradingApp() {
  const [state, setState] = useState<CryptoState | null>(null);
  const [stateError, setStateError] = useState<{ message: string; needsLogin?: boolean } | null>(null);
  const [viewMode, setViewMode] = useState<"simple" | "expert">("simple");
  const [tab, setTab] = useState<TabId>("live");
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: "ok" | "err"; msg: string } | null>(null);

  const [alphaCapital, setAlphaCapital] = useState("100");
  const [alphaTarget, setAlphaTarget] = useState("8000");
  const [alphaTopK, setAlphaTopK] = useState(3);
  const [alphaYears, setAlphaYears] = useState(2);
  const [alphaData, setAlphaData] = useState<Analysis | null>(null);
  const [alphaErr, setAlphaErr] = useState<string | null>(null);

  const [paperProfile, setPaperProfile] = useState<"PRUDENT" | "CONVEXITY">("CONVEXITY");

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<WatchItem[]>([]);
  const [catalogInfo, setCatalogInfo] = useState<{ catalogSize: number; binancePairsCount: number } | null>(null);

  const [selectedKey, setSelectedKey] = useState<string>("coingecko:bitcoin:native:-");
  const [horizon, setHorizon] = useState(30);
  const [seed, setSeed] = useState(20261211);
  const [paths, setPaths] = useState(600);
  const [analysis, setAnalysis] = useState<Analysis | null>(null);
  const [analysisErr, setAnalysisErr] = useState<string | null>(null);

  const [orderSide, setOrderSide] = useState<"BUY" | "SELL">("BUY");
  const [orderNotional, setOrderNotional] = useState(String(PAPER_MIN_ENTRY_USD));
  const [orderSl, setOrderSl] = useState("");
  const [orderTp, setOrderTp] = useState("");
  const [orderEmotion, setOrderEmotion] = useState<"CALME" | "PEUR" | "FOMO" | "IMPULSION">("CALME");
  const [orderRationale, setOrderRationale] = useState("");
  const [resetCapital, setResetCapital] = useState("10000");

  const [committeeLog, setCommitteeLog] = useState<{ active: boolean; pct: number; logs: string[] }>({
    active: false,
    pct: 0,
    logs: [],
  });

  const showToast = (type: "ok" | "err", msg: string) => {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 7000);
  };

  const fetchState = useCallback(async () => {
    setStateError(null);
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 20_000);
    try {
      const res = await fetch("/api/crypto/state", { cache: "no-store", signal: request.signal });
      if (res.status === 401) {
        const message = "La session a expiré. Recharge la page pour te reconnecter.";
        setStateError({ message, needsLogin: true });
        showToast("err", message);
        return;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.mode !== "SIMULATION_ONLY") {
        throw new Error(data?.error || "Le portefeuille crypto est temporairement indisponible.");
      }
      setState(data as CryptoState);
    } catch (e) {
      const message = request.signal.aborted
        ? "Le serveur met trop de temps à répondre. Réessaie dans quelques instants."
        : e instanceof Error ? e.message : "Impossible de charger le portefeuille crypto.";
      setStateError({ message });
      showToast("err", message);
    } finally {
      clearTimeout(timeout);
    }
  }, []);

  const fetchAnalysis = useCallback(
    async (opts?: { archive?: boolean }) => {
      if (!selectedKey) return;
      setBusy("analyze");
      setAnalysisErr(null);
      try {
        const qs = new URLSearchParams({
          assetKey: selectedKey,
          horizon: String(horizon),
          seed: String(seed),
          paths: String(paths),
          capital: String(state?.paper.initialVirtualEquityUsd || 10000),
          archive: opts?.archive ? "1" : "0",
        });
        const res = await fetch(`/api/crypto/analyze?${qs.toString()}`, { cache: "no-store" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Erreur analyse");
        setAnalysis(data);
        if (opts?.archive) showToast("ok", `Run archivé (manifeste ${String(data.monteCarlo.manifestHash).slice(0, 10)}…).`);
      } catch (e) {
        setAnalysis(null);
        setAnalysisErr(e instanceof Error ? e.message : "Erreur analyse");
      } finally {
        setBusy(null);
      }
    },
    [selectedKey, horizon, seed, paths, state?.paper.initialVirtualEquityUsd]
  );

  const fetchAlphaMax = useCallback(async () => {
    setBusy("alphamax");
    setAlphaErr(null);
    try {
      const qs = new URLSearchParams({
        capital: String(Number(alphaCapital) || 100),
        target: String(Number(alphaTarget) || 8000),
        topK: String(alphaTopK),
        years: String(alphaYears),
      });
      const res = await fetch(`/api/crypto/alphamax?${qs.toString()}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erreur Alpha-Max");
      setAlphaData(data);
    } catch (e) {
      setAlphaData(null);
      setAlphaErr(e instanceof Error ? e.message : "Erreur Alpha-Max");
    } finally {
      setBusy(null);
    }
  }, [alphaCapital, alphaTarget, alphaTopK, alphaYears]);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  useEffect(() => {
    if (tab === "alphamax") {
      fetchAlphaMax();
    } else if (tab === "lab" || tab === "arena" || tab === "paper") {
      fetchAnalysis();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, tab]);

  const handleSync = async () => {
    setBusy("sync");
    try {
      const res = await fetch("/api/crypto/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetKey: selectedKey }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erreur synchro");
      showToast(
        "ok",
        `Synchro OK : ${data.market.syncedAssets.length} cryptos (${data.market.totalBars} bougies), ${data.macro.synced.length} séries macro/on-chain, ${data.news.inserted} nouvelles actus.`
      );
      await fetchState();
      if (tab === "alphamax") await fetchAlphaMax();
      else if (tab !== "market" && tab !== "news") await fetchAnalysis();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur synchro");
    } finally {
      setBusy(null);
    }
  };

  const handleSearch = async (q: string) => {
    setBusy("search");
    try {
      const res = await fetch(`/api/crypto/search?q=${encodeURIComponent(q)}`, { cache: "no-store" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erreur recherche");
      setSearchResults(data.results);
      setCatalogInfo({ catalogSize: data.catalogSize, binancePairsCount: data.binancePairsCount });
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur recherche");
    } finally {
      setBusy(null);
    }
  };

  const handleAdd = async (item: WatchItem) => {
    setBusy(`add-${item.assetKey}`);
    try {
      const res = await fetch("/api/crypto/watchlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add",
          item: {
            assetKey: item.assetKey,
            symbol: item.symbol,
            name: item.name,
            coingeckoId: item.coingeckoId,
            binanceSymbol: item.binanceSymbol,
            yahooSymbol: item.yahooSymbol,
            marketCapRank: item.marketCapRank,
            lastPriceUsd: item.lastPriceUsd,
            priceChange24hPct: item.priceChange24hPct,
            volume24hUsd: item.volume24hUsd,
            marketCapUsd: item.marketCapUsd ?? null,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erreur ajout");
      showToast("ok", `${item.symbol} ajouté (${data.barsInserted} bougies via ${data.source ?? "aucune source"}).`);
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur ajout");
    } finally {
      setBusy(null);
    }
  };

  const handleRemove = async (assetKey: string) => {
    await fetch("/api/crypto/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "remove", assetKey }),
    });
    await fetchState();
  };

  const handleOrder = async () => {
    setBusy("order");
    try {
      const res = await fetch("/api/crypto/paper", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "order",
          clientRequestId: `UI_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          assetKey: selectedKey,
          side: orderSide,
          orderType: "MARKET",
          notionalUsd: Number(orderNotional.replace(",", ".")),
          stopLossUsd: orderSl ? Number(orderSl.replace(",", ".")) : null,
          takeProfitUsd: orderTp ? Number(orderTp.replace(",", ".")) : null,
          emotionalTag: orderEmotion,
          riskProfile: paperProfile,
          rationale: orderRationale || undefined,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Ordre refusé");
      showToast("ok", data.message);
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Ordre refusé");
    } finally {
      setBusy(null);
    }
  };

  const handleReset = async () => {
    if (!window.confirm("Réinitialiser complètement le portefeuille virtuel ?")) return;
    const res = await fetch("/api/crypto/paper", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "reset", capitalUsd: Number(resetCapital) }),
    });
    const data = await res.json();
    showToast(res.ok ? "ok" : "err", data.message ?? data.error);
    await fetchState();
  };

  const handleCommittee = async () => {
    setBusy("committee");
    setCommitteeLog({ active: true, pct: 5, logs: ["Préparation du contexte quantitatif + actus..."] });
    try {
      const res = await fetch("/api/crypto/committee", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ assetKey: selectedKey }),
      });
      if (!res.body) throw new Error("Flux indisponible");
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const events = buf.split("\n\n");
        buf = events.pop() ?? "";
        for (const ev of events) {
          const evName = /event: (\w+)/.exec(ev)?.[1];
          const dataLine = /data: (.*)/s.exec(ev)?.[1];
          if (!evName || !dataLine) continue;
          const payload = JSON.parse(dataLine);
          if (evName === "progress") {
            setCommitteeLog((p) => ({ active: true, pct: payload.pct, logs: [...p.logs.slice(-8), payload.detail] }));
          } else if (evName === "result") {
            showToast(
              payload.usedFallback ? "err" : "ok",
              payload.usedFallback
                ? `Codex indisponible → abstention (choc nul). ${payload.errorReason?.slice(0, 120) ?? ""}`
                : "Comité Codex Crypto terminé : choc actu borné appliqué à la simulation."
            );
          } else if (evName === "error") {
            throw new Error(payload.error);
          }
        }
      }
      await fetchState();
      await fetchAnalysis();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur comité");
    } finally {
      setBusy(null);
      setCommitteeLog((p) => ({ ...p, active: false, pct: 100 }));
    }
  };

  if (!state) {
    return (
      <div className="mx-auto max-w-7xl space-y-3 px-4 py-10 text-sm text-slate-300">
        {stateError ? (
          <>
            <p role="alert">{stateError.message}</p>
            <button type="button" className="rounded border border-slate-600 px-3 py-1.5 hover:bg-slate-800"
              onClick={() => stateError.needsLogin ? window.location.reload() : void fetchState()}>
              {stateError.needsLogin ? "Se reconnecter" : "Réessayer"}
            </button>
          </>
        ) : <p role="status">Chargement du mode Trading (simulation)…</p>}
      </div>
    );
  }

  const selected = state.watchlist.find((w) => w.assetKey === selectedKey) ?? state.watchlist[0];
  const snap = analysis?.snapshot;
  const mc = analysis?.monteCarlo;
  const arena = analysis?.arena;
  const regime = snap?.regime?.value;
  const macroVal = (id: string) => state.macro.find((m) => m.seriesId === id);

  const tabs: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: "live", label: "Profit en Direct & Pilote Auto", icon: <Zap className="h-3.5 w-3.5" /> },
    { id: "alphamax", label: "Alpha-Max Multi-Cryptos", icon: <Flame className="h-3.5 w-3.5" /> },
    { id: "market", label: "Marché & Univers (14k+)", icon: <Search className="h-3.5 w-3.5" /> },
    { id: "lab", label: "Labo Maths & Sciences", icon: <Atom className="h-3.5 w-3.5" /> },
    { id: "arena", label: "Arène Mono-Crypto", icon: <Swords className="h-3.5 w-3.5" /> },
    { id: "paper", label: "Paper Trading", icon: <Wallet className="h-3.5 w-3.5" /> },
    { id: "news", label: "Actus & Comité IA", icon: <Newspaper className="h-3.5 w-3.5" /> },
  ];

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      <header className="mb-5 flex flex-col gap-4 border-b border-slate-800 pb-5 md:flex-row md:items-center md:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-white">TRADING CRYPTO LAB</h1>
            <span className="rounded-full border border-fuchsia-500/50 bg-fuchsia-500/15 px-2.5 py-0.5 text-xs font-bold text-fuchsia-200">
              SIMULATION
            </span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                state.paper.invariantBalanced
                  ? "border border-sky-500/40 bg-sky-500/10 text-sky-300"
                  : "border border-red-500/40 bg-red-500/10 text-red-300"
              }`}
            >
              {state.paper.invariantBalanced ? "Partie Double Virtuelle OK" : "ERREUR COMPTABLE"}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Toutes les cryptos • Maths & Sciences (Hurst, Shannon, Kalman, GARCH, Monte Carlo) • Actus point-in-time • 0 argent réel
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-xs">
            <button
              onClick={() => {
                setViewMode("simple");
                setTab("live");
              }}
              className={`rounded-md px-3 py-1.5 font-semibold transition ${
                viewMode === "simple" ? "bg-emerald-600 text-white shadow" : "text-slate-400 hover:text-white"
              }`}
            >
              Mode Simple (Direct)
            </button>
            <button
              onClick={() => setViewMode("expert")}
              className={`rounded-md px-3 py-1.5 font-semibold transition ${
                viewMode === "expert" ? "bg-fuchsia-600 text-white shadow" : "text-slate-400 hover:text-white"
              }`}
            >
              Mode Expert (7 onglets)
            </button>
          </div>
          {viewMode === "expert" ? (
            <select
              value={selectedKey}
              onChange={(e) => setSelectedKey(e.target.value)}
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-100"
              title="Crypto inspectée dans les onglets Labo / Arène Mono / Paper manuel"
            >
              {state.watchlist.map((w) => (
                <option key={w.assetKey} value={w.assetKey}>
                  {w.symbol} — {w.name}
                </option>
              ))}
            </select>
          ) : (
            <span className="rounded-lg border border-fuchsia-500/30 bg-fuchsia-500/10 px-3 py-1.5 text-xs font-semibold text-fuchsia-200">
              Univers Multi-Cryptos : 120+ Binance Spot ({state.watchlist.length} cœur)
            </span>
          )}
          <button
            onClick={handleSync}
            disabled={busy !== null}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busy === "sync" ? "animate-spin" : ""}`} />
            Synchroniser Cryptos & Actus
          </button>
          {viewMode === "expert" && (
            <button
              onClick={handleCommittee}
              disabled={busy !== null}
              className="inline-flex items-center gap-2 rounded-lg border border-fuchsia-500/50 bg-fuchsia-600/20 px-3.5 py-2 text-xs font-medium text-fuchsia-200 hover:bg-fuchsia-600/30 disabled:opacity-50"
            >
              <Bot className="h-3.5 w-3.5" />
              {busy === "committee" ? "Codex Crypto…" : `Comité Codex (${selected?.symbol ?? "—"})`}
            </button>
          )}
        </div>
      </header>

      {toast && (
        <div
          className={`mb-4 rounded-lg border px-4 py-2.5 text-sm ${
            toast.type === "ok" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200" : "border-red-500/40 bg-red-500/10 text-red-200"
          }`}
        >
          {toast.msg}
        </div>
      )}

      {committeeLog.active && (
        <div className="mb-4 rounded-lg border border-fuchsia-500/30 bg-fuchsia-500/5 p-3 text-xs text-fuchsia-100">
          <div className="mb-2 h-1.5 w-full overflow-hidden rounded bg-slate-800">
            <div className="h-full bg-fuchsia-500 transition-all" style={{ width: `${committeeLog.pct}%` }} />
          </div>
          {committeeLog.logs.map((l, i) => (
            <div key={i} className="font-mono text-[11px] text-fuchsia-200/80">
              › {l}
            </div>
          ))}
        </div>
      )}

      {/* Global macro strip */}
      <div className={`mb-5 grid grid-cols-2 gap-2 ${viewMode === "expert" ? "md:grid-cols-5" : "md:grid-cols-4"}`}>
        <Metric
          label="Fear & Greed Crypto"
          value={macroVal("CRYPTO_FEAR_GREED") ? `${macroVal("CRYPTO_FEAR_GREED")!.value}/100` : "—"}
          hint="Source : Alternative.me"
        />
        <Metric label="Dominance BTC" value={macroVal("BTC_DOMINANCE_PCT") ? `${macroVal("BTC_DOMINANCE_PCT")!.value} %` : "—"} hint="CoinGecko Global" />
        <Metric
          label="Market Cap Crypto"
          value={macroVal("CRYPTO_TOTAL_MCAP_USD_B") ? `${macroVal("CRYPTO_TOTAL_MCAP_USD_B")!.value} Md$` : "—"}
          hint="CoinGecko Global"
        />
        <Metric label="TVL DeFi" value={macroVal("DEFI_TOTAL_TVL_USD_B") ? `${macroVal("DEFI_TOTAL_TVL_USD_B")!.value} Md$` : "—"} hint="DeFiLlama" />
        {viewMode === "expert" && (
          <Metric
            label="Capital Virtuel"
            value={fmtUsd(state.paper.totalEquityUsd)}
            hint={`${fmtPct(state.paper.drawdownFromInitialPct)} vs départ`}
            tone={state.paper.drawdownFromInitialPct >= 0 ? "good" : "bad"}
          />
        )}
      </div>

      {viewMode === "expert" && (
        <nav className="mb-5 flex flex-wrap gap-1.5">
          {tabs.map((t) => (
            <button
              key={t.id}
              onClick={() => setTab(t.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
                tab === t.id ? "bg-fuchsia-600 text-white" : "border border-slate-800 bg-slate-900 text-slate-400 hover:text-white"
              }`}
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </nav>
      )}

      {/* ============ LIVE PROFIT & AUTO-PILOT (SIMPLE DEFAULT) ============ */}
      {(viewMode === "simple" || tab === "live") && (
        <LiveProfitCockpit
          onOpenAsset={(key) => {
            setSelectedKey(key);
            setViewMode("expert");
            setTab("lab");
          }}
          onRefreshGlobal={fetchState}
        />
      )}

      {/* ============ ALPHA-MAX MULTI-CRYPTOS ============ */}
      {viewMode === "expert" && tab === "alphamax" && (
        <div className="space-y-4">
          <Card
            title="Alpha-Max Convexity Engine — Rotation Multi-Cryptos (3 moteurs sur 1 book)"
            icon={<Flame className="h-4 w-4 text-fuchsia-400" />}
            right={
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-300">
                <label>
                  Départ ($/€){" "}
                  <input value={alphaCapital} onChange={(e) => setAlphaCapital(e.target.value)} className="w-16 rounded bg-slate-950 px-1.5 py-0.5" />
                </label>
                <label>
                  Objectif{" "}
                  <input value={alphaTarget} onChange={(e) => setAlphaTarget(e.target.value)} className="w-20 rounded bg-slate-950 px-1.5 py-0.5" />
                </label>
                <label>
                  Top-K{" "}
                  <select value={alphaTopK} onChange={(e) => setAlphaTopK(Number(e.target.value))} className="rounded bg-slate-950 px-1.5 py-0.5">
                    {[2, 3, 4, 5].map((k) => (
                      <option key={k} value={k}>
                        Top {k}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Bootstrap{" "}
                  <select value={alphaYears} onChange={(e) => setAlphaYears(Number(e.target.value))} className="rounded bg-slate-950 px-1.5 py-0.5">
                    {[1, 2, 3, 4].map((y) => (
                      <option key={y} value={y}>
                        {y} an{y > 1 ? "s" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  onClick={fetchAlphaMax}
                  disabled={busy !== null}
                  className="rounded bg-fuchsia-600 px-2.5 py-1 font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-50"
                >
                  {busy === "alphamax" ? "Calcul…" : "Simuler"}
                </button>
              </div>
            }
          >
            {alphaErr && (
              <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200">
                {alphaErr} — Clique sur <strong>« Synchroniser Cryptos & Actus »</strong> en haut pour charger les 32 cryptos multi-secteurs.
              </div>
            )}

            {alphaData && (
              <div className="space-y-4">
                <div
                  className={`rounded-lg border px-4 py-2.5 text-xs font-medium ${
                    alphaData.regimeToday.attackModeActive
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
                      : "border-amber-500/40 bg-amber-500/10 text-amber-200"
                  }`}
                >
                  {alphaData.regimeToday.summary} ({alphaData.universeCount} cryptos actives • {alphaData.periodStart} → {alphaData.periodEnd})
                </div>

                <AlphaMaxEquityChart portfolios={alphaData.portfolios} />

                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="text-slate-500">
                      <tr>
                        <th className="py-1.5 text-left">Portefeuille</th>
                        <th className="text-right">Capital Final</th>
                        <th className="text-right">Multiple</th>
                        <th className="text-right">CAGR</th>
                        <th className="text-right">Sharpe</th>
                        <th className="text-right">OOS Holdout</th>
                        <th className="text-right">Max DD</th>
                        <th className="text-right">Win %</th>
                        <th className="text-right">Trades</th>
                      </tr>
                    </thead>
                    <tbody>
                      {alphaData.portfolios.map((p: any) => (
                        <tr key={p.id} className={`border-t border-slate-800/70 ${p.id === "ALPHA_MAX_CONVEXITY" ? "bg-fuchsia-500/10" : ""}`}>
                          <td className="py-1.5" title={p.description}>
                            <span className="font-semibold text-slate-100">{p.name}</span>
                          </td>
                          <td className="text-right font-semibold text-slate-100">{fmtUsd(p.finalCapital, 0)}</td>
                          <td className="text-right font-bold text-fuchsia-300">×{p.multipleX}</td>
                          <td className={`text-right ${p.cagrPct >= 0 ? "text-emerald-300" : "text-red-300"}`}>{fmtPct(p.cagrPct, 1)}</td>
                          <td className="text-right">{p.sharpe365}</td>
                          <td className={`text-right ${p.oosHoldoutSharpe365 >= 0 ? "text-emerald-300" : "text-red-300"}`}>{p.oosHoldoutSharpe365}</td>
                          <td className="text-right text-red-300">{p.maxDrawdownPct} %</td>
                          <td className="text-right">{p.winRatePct} %</td>
                          <td className="text-right">{p.tradesCount}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Honest Bootstrap Probabilities & Cost Stress */}
                <div className="grid grid-cols-2 gap-2 md:grid-cols-6">
                  <Metric
                    label={`P(atteindre ${alphaData.bootstrap.targetCapital})`}
                    value={`${alphaData.bootstrap.pReachTargetPct} %`}
                    hint={`Sur ${alphaData.bootstrap.horizonYears} an(s) • 400 tirages par blocs 14j`}
                    tone={alphaData.bootstrap.pReachTargetPct >= 10 ? "good" : "neutral"}
                  />
                  <Metric label="P(×10)" value={`${alphaData.bootstrap.pReach10xPct} %`} hint="Multiplier par 10" />
                  <Metric label="Médiane (P50)" value={fmtUsd(alphaData.bootstrap.medianFinalCapital, 0)} hint={`P90 : ${fmtUsd(alphaData.bootstrap.p90FinalCapital, 0)}`} />
                  <Metric label="P(perdre ≥ 50 %)" value={`${alphaData.bootstrap.pLose50Pct} %`} tone="bad" />
                  <Metric label="P(ruine ≥ 90 %)" value={`${alphaData.bootstrap.pLose90Pct} %`} tone="bad" />
                  <Metric
                    label="Stress coûts 1×/2×/3×"
                    value={`${fmtUsd(alphaData.costStress.x1Final, 0)} / ${fmtUsd(alphaData.costStress.x2Final, 0)} / ${fmtUsd(alphaData.costStress.x3Final, 0)}`}
                    hint={alphaData.costStress.survives2xCosts ? "Bat encore BTC à frais ×2" : "Sensible aux frais ×2"}
                  />
                </div>

                {/* Today's Multi-Crypto Signal Leaderboard */}
                <div>
                  <h4 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">
                    Classement Live Alpha-Max — Top Signaux du Jour (clique pour ouvrir le Labo)
                  </h4>
                  <div className="max-h-80 overflow-y-auto">
                    <table className="w-full text-xs">
                      <thead className="sticky top-0 bg-slate-900 text-slate-500">
                        <tr>
                          <th className="py-1.5 text-left">Crypto</th>
                          <th className="text-left">Secteur</th>
                          <th className="text-left">Moteur</th>
                          <th className="text-right">Score</th>
                          <th className="text-right">7j / 30j</th>
                          <th className="text-right">ATR 14j</th>
                          <th className="text-right">Chandelier Stop</th>
                          <th className="text-right">Poids Cible</th>
                        </tr>
                      </thead>
                      <tbody>
                        {alphaData.todaySignals.map((s: any) => (
                          <tr
                            key={s.assetKey}
                            onClick={() => {
                              setSelectedKey(s.assetKey);
                              setTab("lab");
                            }}
                            className={`cursor-pointer border-t border-slate-800/70 hover:bg-slate-800/40 ${
                              s.recommendedWeightPct > 0 ? "bg-emerald-500/10" : ""
                            }`}
                          >
                            <td className="py-1.5 font-semibold text-slate-100">
                              {s.symbol} <span className="font-normal text-slate-400">{fmtUsd(s.lastPriceUsd)}</span>
                            </td>
                            <td className="text-[10px] text-slate-400">{s.sector}</td>
                            <td>
                              <span
                                className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                                  s.engineTag === "MOMENTUM"
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : s.engineTag === "SQUEEZE"
                                    ? "bg-fuchsia-500/20 text-fuchsia-300"
                                    : s.engineTag === "CAPITULATION"
                                    ? "bg-cyan-500/20 text-cyan-300"
                                    : "bg-slate-800 text-slate-400"
                                }`}
                              >
                                {s.engineTag}
                              </span>
                            </td>
                            <td className="text-right font-mono">{s.momentumScore}</td>
                            <td className="text-right">
                              <span className={s.ret7dPct >= 0 ? "text-emerald-300" : "text-red-300"}>{fmtPct(s.ret7dPct, 0)}</span>
                              {" / "}
                              <span className={s.ret30dPct >= 0 ? "text-emerald-300" : "text-red-300"}>{fmtPct(s.ret30dPct, 0)}</span>
                            </td>
                            <td className="text-right text-slate-400">{s.atr14Pct} %</td>
                            <td className="text-right text-amber-300">{fmtUsd(s.chandelierStopUsd)}</td>
                            <td className="text-right font-bold text-emerald-300">
                              {s.recommendedWeightPct > 0 ? `${s.recommendedWeightPct} %` : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="space-y-1 text-[11px] text-slate-500">
                  {alphaData.warnings.map((w: string, i: number) => (
                    <div key={i}>⚠ {w}</div>
                  ))}
                  <div>Manifeste SHA-256 : <span className="font-mono">{String(alphaData.manifestHash).slice(0, 16)}…</span></div>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      {/* ============ MARKET ============ */}
      {tab === "market" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <Card
            title="Recherche universelle — toutes les cryptos"
            icon={<Search className="h-4 w-4 text-fuchsia-300" />}
            right={
              catalogInfo && (
                <span className="text-[11px] text-slate-500">
                  Catalogue : {catalogInfo.catalogSize.toLocaleString("fr-FR")} coins • {catalogInfo.binancePairsCount} paires Binance
                </span>
              )
            }
          >
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSearch(query);
              }}
              className="mb-3 flex gap-2"
            >
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="BTC, pepe, render, TAO, kaspa… (vide = Top 100)"
                className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100"
              />
              <button
                type="submit"
                disabled={busy !== null}
                className="rounded-lg bg-fuchsia-600 px-4 py-2 text-xs font-semibold text-white hover:bg-fuchsia-500 disabled:opacity-50"
              >
                {busy === "search" ? "…" : "Chercher"}
              </button>
            </form>
            <div className="max-h-[480px] overflow-y-auto">
              <table className="w-full text-xs">
                <thead className="sticky top-0 bg-slate-900 text-slate-500">
                  <tr>
                    <th className="py-1.5 text-left">#</th>
                    <th className="text-left">Crypto</th>
                    <th className="text-right">Prix</th>
                    <th className="text-right">24h</th>
                    <th className="text-center">Source</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {searchResults.map((r) => {
                    const inWl = state.watchlist.some((w) => w.assetKey === r.assetKey);
                    return (
                      <tr key={r.assetKey} className="border-t border-slate-800/70">
                        <td className="py-1.5 text-slate-500">{r.marketCapRank ?? "—"}</td>
                        <td>
                          <span className="font-semibold text-slate-100">{r.symbol}</span>{" "}
                          <span className="text-slate-400">{r.name}</span>
                        </td>
                        <td className="text-right text-slate-200">{fmtUsd(r.lastPriceUsd)}</td>
                        <td className={`text-right ${(r.priceChange24hPct ?? 0) >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                          {fmtPct(r.priceChange24hPct)}
                        </td>
                        <td className="text-center text-[10px] text-slate-500">{r.binanceSymbol ? "Binance" : "CG/Yahoo"}</td>
                        <td className="text-right">
                          <button
                            disabled={inWl || busy !== null}
                            onClick={() => handleAdd(r)}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                          >
                            <Plus className="h-3 w-3" />
                            {inWl ? "Suivie" : busy === `add-${r.assetKey}` ? "…" : "Ajouter"}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                  {!searchResults.length && (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-slate-500">
                        Lance une recherche (ou vide pour le Top 100 par capitalisation). Plus de 10 000 cryptos sont accessibles.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </Card>

          <Card title={`Watchlist suivie (${state.watchlist.length})`} icon={<Activity className="h-4 w-4 text-sky-300" />}>
            <table className="w-full text-xs">
              <thead className="text-slate-500">
                <tr>
                  <th className="py-1.5 text-left">Crypto</th>
                  <th className="text-right">Prix</th>
                  <th className="text-right">24h</th>
                  <th className="text-right">Volume 24h</th>
                  <th className="text-right">Historique</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {state.watchlist.map((w) => (
                  <tr
                    key={w.assetKey}
                    className={`cursor-pointer border-t border-slate-800/70 hover:bg-slate-800/40 ${
                      w.assetKey === selectedKey ? "bg-fuchsia-500/10" : ""
                    }`}
                    onClick={() => {
                      setSelectedKey(w.assetKey);
                      setTab("lab");
                    }}
                  >
                    <td className="py-1.5">
                      <span className="font-semibold text-slate-100">{w.symbol}</span> <span className="text-slate-400">{w.name}</span>
                    </td>
                    <td className="text-right text-slate-200">{fmtUsd(w.lastPriceUsd)}</td>
                    <td className={`text-right ${(w.priceChange24hPct ?? 0) >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                      {fmtPct(w.priceChange24hPct)}
                    </td>
                    <td className="text-right text-slate-400">{fmtBig(w.volume24hUsd)}</td>
                    <td className={`text-right ${(w.barsCount ?? 0) >= 40 ? "text-slate-400" : "text-amber-300"}`}>{w.barsCount ?? 0} j</td>
                    <td className="text-right">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemove(w.assetKey);
                        }}
                        className="text-slate-500 hover:text-red-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="mt-3 text-[11px] text-slate-500">
              Clique une ligne pour ouvrir son labo scientifique. Historique {"<"} 40 j = clique « Synchroniser ».
            </p>
            <div className="mt-4">
              <div className="mb-1 text-[11px] font-semibold uppercase text-slate-500">Qualité des données (Verrou 8)</div>
              <div className="flex flex-wrap gap-1.5">
                {state.quality.map((q) => (
                  <span
                    key={q.source}
                    title={q.last_error ?? ""}
                    className={`rounded px-2 py-0.5 text-[10px] ${
                      q.status === "OK"
                        ? "bg-emerald-500/10 text-emerald-300"
                        : q.status === "DEGRADED"
                        ? "bg-amber-500/10 text-amber-300"
                        : "bg-red-500/10 text-red-300"
                    }`}
                  >
                    {q.source} • {q.status}
                  </span>
                ))}
                {!state.quality.length && <span className="text-[11px] text-slate-500">Aucune synchro encore.</span>}
              </div>
            </div>
          </Card>
        </div>
      )}

      {(tab === "lab" || tab === "arena" || tab === "paper") && analysisErr && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          <AlertTriangle className="h-4 w-4" />
          {analysisErr}
        </div>
      )}

      {/* ============ LAB ============ */}
      {tab === "lab" && snap && mc && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-3 rounded-xl border border-slate-800 bg-slate-900/60 p-4">
            <div className="text-2xl font-bold text-white">
              {snap.symbol} <span className="text-lg font-normal text-slate-300">{fmtUsd(snap.currentPrice)}</span>
            </div>
            {regime && (
              <span className={`rounded-full border px-3 py-1 text-xs font-bold ${REGIME_LABELS[regime.regime].cls}`}>
                Régime : {REGIME_LABELS[regime.regime].label}
              </span>
            )}
            <span className="rounded-full border border-slate-700 px-2.5 py-0.5 text-[11px] text-slate-400">
              {snap.sampleSize} rendements • qualité {snap.hurst.quality} • au {snap.asOf}
            </span>
            <p className="w-full text-sm text-slate-300">{regime?.rationale}</p>
          </div>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <Metric
              label="Exposant de Hurst (R/S)"
              value={`${snap.hurst.value.hurst}`}
              hint={`IC 90 % [${snap.hurst.value.ciLow} ; ${snap.hurst.value.ciHigh}] → ${
                snap.hurst.value.classification === "TRENDING"
                  ? "persistance (tendance)"
                  : snap.hurst.value.classification === "MEAN_REVERTING"
                  ? "anti-persistance (retour moyenne)"
                  : "indéterminé (≈ marche aléatoire)"
              }`}
            />
            <Metric
              label="Entropie de Shannon"
              value={`${(snap.shannon.value.normalizedEntropy * 100).toFixed(1)} %`}
              hint={`Prévisibilité descriptive ${(snap.shannon.value.predictabilityIndex * 100).toFixed(1)} % (≠ proba de gain)`}
            />
            <Metric
              label="Pente Kalman"
              value={`${snap.kalman.value.velocityDailyPct >= 0 ? "+" : ""}${snap.kalman.value.velocityDailyPct} %/j`}
              hint={`Innovation Z = ${snap.kalman.value.innovationZ}`}
              tone={snap.kalman.value.velocityDailyPct >= 0 ? "good" : "bad"}
            />
            <Metric
              label="Volatilité GARCH(1,1)"
              value={`${(snap.volatility.value.garchAnnualized * 100).toFixed(0)} %/an`}
              hint={`α=${snap.volatility.value.alpha} β=${snap.volatility.value.beta} • EWMA ${(snap.volatility.value.ewmaAnnualized * 100).toFixed(0)} %`}
            />
            <Metric
              label="Queues épaisses"
              value={`Student-t ν=${snap.volatility.value.studentTDf}`}
              hint={`Sauts Merton : λ=${(snap.volatility.value.jumpLambdaDaily * 100).toFixed(1)} %/j, moy ${snap.volatility.value.jumpMeanPct} %`}
            />
            <Metric
              label="VaR / CVaR 95 % (1 jour)"
              value={`${snap.tailRisk.value.var95DailyPct} % / ${snap.tailRisk.value.cvar95DailyPct} %`}
              hint={`99 % : ${snap.tailRisk.value.var99DailyPct} % / ${snap.tailRisk.value.cvar99DailyPct} % • dépassements ${snap.tailRisk.value.exceedances95Count}/${snap.tailRisk.value.expectedExceedances95} attendus`}
              tone="bad"
            />
            <Metric
              label="Drawdown"
              value={`${snap.tailRisk.value.currentDrawdownPct} %`}
              hint={`Max historique ${snap.tailRisk.value.maxDrawdownPct} %`}
              tone={snap.tailRisk.value.currentDrawdownPct > -15 ? "neutral" : "bad"}
            />
            <Metric
              label="Quarter-Kelly plafonné"
              value={snap.kelly.value.enabled ? `${snap.kelly.value.appliedWeightPct} % NAV` : "Désactivé"}
              hint={snap.kelly.value.reason}
            />
            <Metric
              label="Corrélation / Beta vs BTC"
              value={snap.betaVsBtc ? `ρ ${snap.betaVsBtc.correlation60d ?? "—"} • β ${snap.betaVsBtc.beta60d ?? "—"}` : snap.symbol === "BTC" ? "Référence" : "—"}
              hint={snap.betaVsBtc ? `60 j (${snap.betaVsBtc.alignedDays} jours alignés)` : undefined}
            />
            <Metric
              label="Corrélation / Beta vs S&P 500"
              value={snap.betaVsSp500 ? `ρ ${snap.betaVsSp500.correlation60d ?? "—"} • β ${snap.betaVsSp500.beta60d ?? "—"}` : "—"}
              hint={snap.betaVsSp500 ? `Dates UTC alignées, sans forward-fill (${snap.betaVsSp500.alignedDays} j)` : "Synchronise pour charger ^GSPC"}
            />
            <Metric
              label="Funding perpétuel"
              value={analysis.derivatives?.fundingRate != null ? `${(analysis.derivatives.fundingRate * 100).toFixed(4)} %` : "—"}
              hint="> 0,05 % = longs surchargés (risque de purge)"
            />
            <Metric label="Open Interest" value={fmtBig(analysis.derivatives?.openInterestUsd)} hint="Binance Futures (archivé localement)" />
          </div>

          <Card title="Filtre de Kalman vs prix (180 derniers jours)" icon={<FlaskConical className="h-4 w-4 text-amber-300" />}>
            <KalmanChart series={snap.kalman.value.series} />
          </Card>

          <Card
            title={`Monte Carlo ${mc.paths} trajectoires — Student-t + Sauts de Merton (${mc.horizonDays} j)`}
            icon={<Atom className="h-4 w-4 text-fuchsia-300" />}
            right={
              <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                <label>
                  Horizon{" "}
                  <select value={horizon} onChange={(e) => setHorizon(Number(e.target.value))} className="rounded bg-slate-950 px-1 py-0.5">
                    {[7, 14, 30, 60, 90, 180].map((h) => (
                      <option key={h} value={h}>
                        {h} j
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Trajectoires{" "}
                  <select value={paths} onChange={(e) => setPaths(Number(e.target.value))} className="rounded bg-slate-950 px-1 py-0.5">
                    {[300, 600, 1000].map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Seed{" "}
                  <input
                    value={seed}
                    onChange={(e) => setSeed(Number(e.target.value) || 1)}
                    className="w-24 rounded bg-slate-950 px-1 py-0.5"
                  />
                </label>
                <button onClick={() => fetchAnalysis()} disabled={busy !== null} className="rounded bg-fuchsia-600 px-2 py-0.5 text-white disabled:opacity-50">
                  {busy === "analyze" ? "…" : "Relancer"}
                </button>
                <button onClick={() => fetchAnalysis({ archive: true })} disabled={busy !== null} className="rounded border border-slate-600 px-2 py-0.5 disabled:opacity-50">
                  Archiver run
                </button>
              </div>
            }
          >
            <MonteCarloFanChart data={mc.fanChart} noNews={analysis.monteCarloNoNews.fanChart} />
            <div className="mt-3 grid grid-cols-2 gap-2 md:grid-cols-6">
              <Metric label="Médiane P50" value={fmtUsd(mc.medianTerminalPrice)} hint={fmtPct(mc.medianReturnPct)} />
              <Metric label="Proba de perte" value={`${mc.probLossPct} %`} />
              <Metric label="Proba DD ≥ 30 %" value={`${mc.probDrawdown30Pct} %`} tone="bad" />
              <Metric label="Proba ruine (DD ≥ 70 %)" value={`${mc.probRuin70Pct} %`} tone="bad" />
              <Metric label="Expected Shortfall 5 %" value={`${mc.expectedShortfall95Pct} %`} tone="bad" />
              <Metric
                label="Choc actu appliqué"
                value={mc.newsShockApplied.direction === "NEUTRAL" ? "Neutre" : `${mc.newsShockApplied.direction === "POSITIVE" ? "+" : "−"}${(mc.newsShockApplied.magnitude0To1 * 100).toFixed(0)} %`}
                hint={
                  analysis.shockSource.runAt
                    ? `Codex ${analysis.shockSource.abstain ? "(abstention)" : ""} • conf ${(mc.newsShockApplied.confidence0To1 * 100).toFixed(0)} % • TTL ${mc.newsShockApplied.ttlHours} h`
                    : "Aucun comité lancé → choc nul"
                }
              />
            </div>
            <p className="mt-3 text-[11px] text-slate-500">
              {mc.disclaimer} Manifeste SHA-256 : <span className="font-mono">{mc.manifestHash.slice(0, 16)}…</span> (même seed = même résultat).
            </p>
          </Card>
        </div>
      )}

      {/* ============ ARENA ============ */}
      {tab === "arena" && arena && (
        <div className="space-y-4">
          <Card
            title={`Arène walk-forward causale — ${arena.symbol} (${arena.periodStart} → ${arena.periodEnd})`}
            icon={<Swords className="h-4 w-4 text-emerald-300" />}
          >
            <ArenaEquityChart strategies={arena.strategies} />
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-slate-500">
                  <tr>
                    <th className="py-1.5 text-left">Stratégie</th>
                    <th className="text-right">Final</th>
                    <th className="text-right">CAGR</th>
                    <th className="text-right">Sharpe (IC 95%)</th>
                    <th className="text-right">DSR (N=5)</th>
                    <th className="text-right">Holdout OOS</th>
                    <th className="text-right">Sortino</th>
                    <th className="text-right">Calmar</th>
                    <th className="text-right">Max DD</th>
                    <th className="text-right">Trades</th>
                    <th className="text-right">Win %</th>
                    <th className="text-right">Profit F.</th>
                    <th className="text-right">Frais+Slip.</th>
                  </tr>
                </thead>
                <tbody>
                  {arena.strategies.map((s: any) => (
                    <tr key={s.id} className={`border-t border-slate-800/70 ${s.id === arena.bestStrategyBySharpe ? "bg-emerald-500/10" : ""}`}>
                      <td className="py-1.5" title={s.description}>
                        <span className="font-semibold text-slate-100">{s.name}</span>
                        {s.id === arena.bestStrategyBySharpe && <span className="ml-1 text-emerald-300">★</span>}
                      </td>
                      <td className="text-right text-slate-200">{fmtUsd(s.finalCapitalUsd, 0)}</td>
                      <td className={`text-right ${s.cagrPct >= 0 ? "text-emerald-300" : "text-red-300"}`}>{fmtPct(s.cagrPct, 1)}</td>
                      <td className="text-right" title={`IC 95% : [${s.sharpeCiLow} ; ${s.sharpeCiHigh}]`}>
                        {s.sharpe365} <span className="text-[10px] text-slate-500">[{s.sharpeCiLow};{s.sharpeCiHigh}]</span>
                      </td>
                      <td className="text-right text-slate-300">{s.deflatedSharpeProbPct} %</td>
                      <td className={`text-right ${s.oosHoldoutSharpe365 >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                        {s.oosHoldoutSharpe365}
                      </td>
                      <td className="text-right">{s.sortino365}</td>
                      <td className="text-right">{s.calmar}</td>
                      <td className="text-right text-red-300">{s.maxDrawdownPct} %</td>
                      <td className="text-right">{s.tradesCount}</td>
                      <td className="text-right">{s.winRatePct} %</td>
                      <td className="text-right">{s.profitFactor}</td>
                      <td className="text-right text-slate-400">{fmtUsd(s.totalFeesAndSlippageUsd, 0)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 grid gap-2 md:grid-cols-2">
              <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 text-xs text-slate-300">
                <div className="mb-1 font-semibold text-slate-100">Verdict honnête</div>
                {arena.beatsBuyAndHoldCount === 0
                  ? "Aucune stratégie active ne bat le Buy & Hold (Sharpe ET capital final) sur cette période : le timing n'apporte pas de valeur prouvée ici."
                  : `${arena.beatsBuyAndHoldCount} stratégie(s) battent le Buy & Hold sur Sharpe ET capital final — à confirmer hors échantillon, une seule période ne prouve rien.`}
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/50 p-3 text-[11px] text-slate-400">
                <div className="mb-1 flex items-center gap-1 font-semibold text-slate-100">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-300" /> Audit de causalité
                </div>
                ✓ Signal clôture t → exécution ouverture t+1 • ✓ Spot uniquement, 0 levier • ✓ SL avant TP si les deux touchés • ✓ Actus
                point-in-time ({arena.newsSignalsUsed} jours de signaux{arena.newsArchiveStartDate ? `, depuis ${arena.newsArchiveStartDate}` : ", archive vide → filtre inactif"}) • Frais {arena.feeBps} pb + demi-spread{" "}
                {arena.halfSpreadBps} pb + impact √participation. Manifeste <span className="font-mono">{arena.manifestHash.slice(0, 12)}…</span>
              </div>
            </div>
            <p className="mt-2 text-[11px] text-slate-500">{arena.disclaimer}</p>
          </Card>
        </div>
      )}

      {/* ============ PAPER ============ */}
      {tab === "paper" && (
        <div className="grid gap-4 lg:grid-cols-3">
          <Card title={`Ticket d'ordre simulé — ${selected?.symbol ?? ""}`} icon={<Wallet className="h-4 w-4 text-fuchsia-300" />}>
            <div className="space-y-3 text-xs">
              <div className="text-slate-400">
                Prix : <span className="font-semibold text-slate-100">{fmtUsd(selected?.lastPriceUsd)}</span>
                {regime && <span className="ml-2">• Régime {REGIME_LABELS[regime.regime].label}</span>}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex rounded-lg border border-slate-700 p-0.5">
                  {(["BUY", "SELL"] as const).map((s) => (
                    <button
                      key={s}
                      onClick={() => setOrderSide(s)}
                      className={`rounded-md px-4 py-1.5 font-semibold ${
                        orderSide === s ? (s === "BUY" ? "bg-emerald-600 text-white" : "bg-red-600 text-white") : "text-slate-400"
                      }`}
                    >
                      {s === "BUY" ? "Acheter" : "Vendre"}
                    </button>
                  ))}
                </div>
                <div className="inline-flex rounded-lg border border-slate-700 p-0.5 text-[11px]">
                  <button
                    onClick={() => setPaperProfile("CONVEXITY")}
                    className={`rounded px-2.5 py-1 font-semibold ${paperProfile === "CONVEXITY" ? "bg-fuchsia-600 text-white" : "text-slate-400"}`}
                  >
                    Convexité (45% / 100€)
                  </button>
                  <button
                    onClick={() => setPaperProfile("PRUDENT")}
                    className={`rounded px-2.5 py-1 font-semibold ${paperProfile === "PRUDENT" ? "bg-sky-600 text-white" : "text-slate-400"}`}
                  >
                    Prudent (5%)
                  </button>
                </div>
              </div>
              <label className="block">
                {orderSide === "BUY" ? `Montant ($, minimum ${PAPER_MIN_ENTRY_USD} $)` : "Montant à vendre ($)"}
                <input inputMode="decimal" value={orderNotional} onChange={(e) => setOrderNotional(e.target.value)} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5" />
              </label>
              {orderSide === "BUY" && (
                <div className="grid grid-cols-2 gap-2">
                  <label>
                    Stop-Loss ($)
                    <input value={orderSl} onChange={(e) => setOrderSl(e.target.value)} placeholder="optionnel" className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5" />
                  </label>
                  <label>
                    Take-Profit ($)
                    <input value={orderTp} onChange={(e) => setOrderTp(e.target.value)} placeholder="optionnel" className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5" />
                  </label>
                </div>
              )}
              {orderSide === "BUY" && snap && selected?.lastPriceUsd && (
                <button
                  onClick={() => {
                    const p = selected.lastPriceUsd!;
                    const sl = p * (1 + snap.tailRisk.value.cvar99DailyPct / 100 * 2);
                    const riskFrac = (p - sl) / p;
                    if (!Number.isFinite(riskFrac) || riskFrac <= 0 || sl <= 0) {
                      showToast("err", "Le CVaR ne permet pas de calculer un stop valide.");
                      return;
                    }
                    const heldUsd = state.paper.positions.find((pos) => pos.assetKey === selectedKey)?.marketValueUsd ?? 0;
                    const baseCostFrac = 2 * (PAPER_TAKER_FEE_BPS + PAPER_DEFAULT_HALF_SPREAD_BPS) / 10_000;
                    const maxNotional = Math.min(
                      state.paper.cashUsd,
                      state.paper.totalEquityUsd * 0.05 - heldUsd,
                      state.paper.totalEquityUsd * 0.01 / (riskFrac + baseCostFrac),
                    );
                    const suggestedUsd = Math.floor(Math.max(0, maxNotional) * 100) / 100;
                    if (suggestedUsd < PAPER_MIN_ENTRY_USD) {
                      setOrderNotional("");
                      showToast("err", `Taille admissible : ${suggestedUsd.toFixed(2)} $. Minimum d’achat simulé : ${PAPER_MIN_ENTRY_USD} $.`);
                      return;
                    }
                    setOrderSl(sl.toPrecision(6));
                    setOrderNotional(suggestedUsd.toFixed(2));
                  }}
                  className="w-full rounded border border-fuchsia-500/40 px-2 py-1.5 text-fuchsia-200 hover:bg-fuchsia-500/10"
                >
                  Taille scientifique (SL = 2× CVaR 99 %, risque 1 %, max 5 % NAV)
                </button>
              )}
              <label className="block">
                Émotion du moment
                <select value={orderEmotion} onChange={(e) => setOrderEmotion(e.target.value as typeof orderEmotion)} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5">
                  <option value="CALME">Calme</option>
                  <option value="PEUR">Peur</option>
                  <option value="FOMO">FOMO</option>
                  <option value="IMPULSION">Impulsion</option>
                </select>
              </label>
              {(orderEmotion === "FOMO" || orderEmotion === "IMPULSION") && (
                <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-amber-200">
                  Signal comportemental : FOMO/impulsion = principale cause de pertes chez les débutants. Attends 24 h avant de valider.
                </div>
              )}
              <label className="block">
                Pourquoi ce trade ? (journal)
                <input value={orderRationale} onChange={(e) => setOrderRationale(e.target.value)} className="mt-1 w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5" />
              </label>
              <button
                onClick={handleOrder}
                disabled={busy !== null}
                className={`w-full rounded-lg py-2 text-sm font-semibold text-white disabled:opacity-50 ${orderSide === "BUY" ? "bg-emerald-600 hover:bg-emerald-500" : "bg-red-600 hover:bg-red-500"}`}
              >
                {busy === "order" ? "…" : `${orderSide === "BUY" ? "Acheter" : "Vendre"} (SIMULATION)`}
              </button>
              <p className="text-[11px] text-slate-500">
                Frais 0,10 % + slippage dynamique (vol × √participation). Verrous : max 5 % NAV par crypto, risque max 1 % par trade si
                SL, pause des achats à −15 %.
              </p>
            </div>
          </Card>

          <div className="space-y-4 lg:col-span-2">
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              <Metric label="Cash virtuel" value={fmtUsd(state.paper.cashUsd)} />
              <Metric label="Positions" value={fmtUsd(state.paper.positionsValueUsd)} />
              <Metric label="PnL latent" value={fmtUsd(state.paper.unrealizedPnlUsd)} tone={state.paper.unrealizedPnlUsd >= 0 ? "good" : "bad"} />
              <Metric label="PnL réalisé / Frais" value={fmtUsd(state.paper.realizedPnlUsd)} hint={`Frais cumulés ${fmtUsd(state.paper.totalFeesUsd)}`} tone={state.paper.realizedPnlUsd >= 0 ? "good" : "bad"} />
            </div>
            {state.paper.drawdownPauseActive && (
              <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2 text-sm text-red-200">
                PAUSE ANTI-RUINE : portefeuille à {state.paper.drawdownFromInitialPct} % — nouveaux achats bloqués. Analyse tes erreurs avant de réinitialiser.
              </div>
            )}
            <Card title="Positions simulées">
              <table className="w-full text-xs">
                <thead className="text-slate-500">
                  <tr>
                    <th className="py-1.5 text-left">Crypto</th>
                    <th className="text-right">Quantité</th>
                    <th className="text-right">PRU</th>
                    <th className="text-right">Prix</th>
                    <th className="text-right">Valeur</th>
                    <th className="text-right">PnL</th>
                    <th className="text-right">Poids</th>
                    <th className="text-right">SL / TP</th>
                  </tr>
                </thead>
                <tbody>
                  {state.paper.positions.map((p) => (
                    <tr key={p.assetKey} className="border-t border-slate-800/70">
                      <td className="py-1.5 font-semibold text-slate-100">{p.symbol}</td>
                      <td className="text-right">{p.qty.toFixed(6)}</td>
                      <td className="text-right">{fmtUsd(p.avgEntryPriceUsd)}</td>
                      <td className="text-right">{fmtUsd(p.lastPriceUsd)}</td>
                      <td className="text-right">{fmtUsd(p.marketValueUsd)}</td>
                      <td className={`text-right ${p.unrealizedPnlUsd >= 0 ? "text-emerald-300" : "text-red-300"}`}>
                        {fmtUsd(p.unrealizedPnlUsd)} ({fmtPct(p.unrealizedPnlPct, 1)})
                      </td>
                      <td className="text-right">{p.weightPct} %</td>
                      <td className="text-right text-slate-400">
                        {p.stopLossUsd ? fmtUsd(p.stopLossUsd) : "—"} / {p.takeProfitUsd ? fmtUsd(p.takeProfitUsd) : "—"}
                      </td>
                    </tr>
                  ))}
                  {!state.paper.positions.length && (
                    <tr>
                      <td colSpan={8} className="py-4 text-center text-slate-500">
                        Aucune position. Capital virtuel 100 % en cash.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </Card>
            <Card
              title="Journal des ordres simulés"
              right={
                <div className="flex items-center gap-1 text-[11px]">
                  <input value={resetCapital} onChange={(e) => setResetCapital(e.target.value)} className="w-20 rounded bg-slate-950 px-1 py-0.5" />
                  <button onClick={handleReset} className="rounded border border-slate-700 px-2 py-0.5 text-slate-300 hover:bg-slate-800">
                    Réinitialiser
                  </button>
                </div>
              }
            >
              <div className="max-h-72 overflow-y-auto">
                <table className="w-full text-xs">
                  <thead className="text-slate-500">
                    <tr>
                      <th className="py-1.5 text-left">Date</th>
                      <th className="text-left">Ordre</th>
                      <th className="text-right">Montant</th>
                      <th className="text-right">Prix exéc.</th>
                      <th className="text-right">Slippage</th>
                      <th className="text-left">Régime</th>
                      <th className="text-left">Émotion</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.orders.map((o) => (
                      <tr key={o.id} className="border-t border-slate-800/70">
                        <td className="py-1.5 text-slate-400">{o.created_at.slice(0, 16).replace("T", " ")}</td>
                        <td className={o.side === "BUY" ? "text-emerald-300" : "text-red-300"}>
                          {o.side} {o.symbol}
                        </td>
                        <td className="text-right">{fmtUsd(o.requested_notional_usd)}</td>
                        <td className="text-right">{fmtUsd(o.executed_price_usd)}</td>
                        <td className="text-right">{o.slippage_bps.toFixed(1)} pb</td>
                        <td className="text-slate-400">{o.regime_at_entry ?? "—"}</td>
                        <td className={o.emotional_tag === "CALME" ? "text-slate-400" : "text-amber-300"}>{o.emotional_tag}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          </div>
        </div>
      )}

      {/* ============ NEWS ============ */}
      {tab === "news" && (
        <div className="grid gap-4 lg:grid-cols-3">
          <div className="lg:col-span-1">
            <Card title="Comité Codex Crypto (consultatif)" icon={<Bot className="h-4 w-4 text-fuchsia-300" />}>
              {state.latestAi?.parsed ? (
                <div className="space-y-3 text-xs text-slate-300">
                  <div className="text-[11px] text-slate-500">
                    {state.latestAi.model_name} • {state.latestAi.created_at.slice(0, 16).replace("T", " ")} •{" "}
                    {state.watchlist.find((w) => w.assetKey === state.latestAi!.asset_key)?.symbol ?? state.latestAi.asset_key}
                  </div>
                  {state.latestAi.parsed.abstain && (
                    <div className="rounded border border-amber-500/40 bg-amber-500/10 p-2 text-amber-200">Abstention : choc actu nul appliqué.</div>
                  )}
                  <p className="text-slate-200">{state.latestAi.parsed.advisory_summary}</p>
                  <div>
                    <div className="mb-1 font-semibold text-slate-100">Probabilités de régime</div>
                    {Object.entries(state.latestAi.parsed.regime_probabilities).map(([k, v]) => (
                      <div key={k} className="mb-1">
                        <div className="flex justify-between text-[11px]">
                          <span>{REGIME_LABELS[k]?.label ?? k}</span>
                          <span>{(v * 100).toFixed(0)} %</span>
                        </div>
                        <div className="h-1.5 rounded bg-slate-800">
                          <div className="h-full rounded bg-fuchsia-500" style={{ width: `${v * 100}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>
                  <div>
                    <div className="mb-1 font-semibold text-slate-100">Choc actu borné (simulation)</div>
                    {state.latestAi.parsed.shock.direction} • magnitude {(state.latestAi.parsed.shock.magnitude0To1 * 100).toFixed(0)} % • confiance{" "}
                    {(state.latestAi.parsed.shock.confidence0To1 * 100).toFixed(0)} % • TTL {state.latestAi.parsed.shock.ttlHours} h
                  </div>
                  <div>
                    <div className="mb-1 font-semibold text-slate-100">Explication débutant</div>
                    <ul className="list-disc space-y-1 pl-4">
                      {state.latestAi.parsed.beginner_explanation.map((b, i) => (
                        <li key={i}>{b}</li>
                      ))}
                    </ul>
                  </div>
                  {state.latestAi.parsed.risk_flags.length > 0 && (
                    <div className="rounded border border-red-500/30 bg-red-500/5 p-2 text-red-200">
                      {state.latestAi.parsed.risk_flags.map((r, i) => (
                        <div key={i}>⚠ {r}</div>
                      ))}
                    </div>
                  )}
                  <p className="text-[11px] text-slate-500">
                    L&apos;IA ne produit jamais d&apos;ordre, de taille ni d&apos;objectif de prix : elle ne fait que borner le choc d&apos;actu du Monte Carlo.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-slate-400">
                  Aucun comité lancé. Sélectionne une crypto puis clique « Comité Codex » en haut à droite.
                </p>
              )}
            </Card>
          </div>
          <div className="lg:col-span-2">
            <Card title={`Actus crypto (${state.news.length}) — point-in-time`} icon={<Newspaper className="h-4 w-4 text-sky-300" />}>
              <div className="max-h-[640px] space-y-2 overflow-y-auto pr-1">
                {state.news.map((n) => (
                  <a
                    key={n.id}
                    href={n.url}
                    target="_blank"
                    rel="noreferrer"
                    className="block rounded-lg border border-slate-800 bg-slate-950/50 p-3 hover:border-slate-600"
                  >
                    <div className="mb-1 flex flex-wrap items-center gap-2 text-[10px]">
                      <span className="text-slate-500">{n.source}</span>
                      <span className="text-slate-600">{n.publishedAt.slice(0, 16).replace("T", " ")}</span>
                      {n.relatedSymbols && <span className="rounded bg-slate-800 px-1.5 text-slate-300">{n.relatedSymbols}</span>}
                      {n.classification !== "UNCLASSIFIED" && (
                        <span
                          className={`rounded px-1.5 ${
                            n.classification === "CHOC_STRUCTUREL"
                              ? "bg-red-500/15 text-red-300"
                              : n.classification === "VOLATILITE"
                              ? "bg-amber-500/15 text-amber-300"
                              : "bg-slate-700/40 text-slate-400"
                          }`}
                        >
                          {n.classification}
                        </span>
                      )}
                      {n.sentimentScore !== null && (
                        <span className={n.sentimentScore >= 0 ? "text-emerald-300" : "text-red-300"}>
                          sentiment {n.sentimentScore >= 0 ? "+" : ""}
                          {n.sentimentScore.toFixed(2)}
                        </span>
                      )}
                    </div>
                    <div className="text-sm text-slate-100">{n.title}</div>
                    {n.summary && <div className="mt-1 line-clamp-2 text-xs text-slate-400">{n.summary}</div>}
                  </a>
                ))}
                {!state.news.length && <p className="text-xs text-slate-500">Aucune actu. Clique « Synchroniser Cryptos & Actus ».</p>}
              </div>
            </Card>
          </div>
        </div>
      )}

      {(tab === "lab" || tab === "arena") && !snap && !analysisErr && (
        <div className="text-sm text-slate-400">{busy === "analyze" ? "Calcul scientifique en cours…" : "Sélectionne une crypto."}</div>
      )}

      <footer className="mt-8 border-t border-slate-800 pt-4 text-[11px] leading-relaxed text-slate-500">
        Mode Trading = simulation éducative isolée (base crypto-sim.db, aucune connexion au PEA, aucun ordre réel, aucune clé d&apos;exchange).
        Les cryptomonnaies peuvent perdre 80 % ou plus de leur valeur. Aucun modèle mathématique ne garantit un rendement. Données : Binance
        public, CoinGecko, Yahoo (non contractuel), Alternative.me, DeFiLlama, RSS, GDELT.
      </footer>
    </div>
  );
}
