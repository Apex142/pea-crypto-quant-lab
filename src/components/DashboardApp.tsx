"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  Bot,
  CheckCircle2,
  CheckSquare,
  Database,
  Download,
  FlaskConical,
  LineChart as LineChartIcon,
  Newspaper,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import { AppState } from "./types";
import {
  BacktestComparisonChart,
  HorizonProjectionChart,
  ProbabilisticFanChart,
  SignalSmaChart,
  StrategyChoiceChart,
} from "./PriceChart";

type TabId = "cockpit" | "ledger" | "charts" | "news" | "backtest" | "studio";

const fmtEur = (micro: number) =>
  new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(micro / 1e6);

const fmtNumEur = (val: number) =>
  new Intl.NumberFormat("fr-FR", { style: "currency", currency: "EUR" }).format(val);

export default function DashboardApp() {
  const [state, setState] = useState<AppState | null>(null);
  const [viewMode, setViewMode] = useState<"essential" | "expert">("essential");
  const [showWhyDetails, setShowWhyDetails] = useState<boolean>(false);
  const [projMonthlyEur, setProjMonthlyEur] = useState<number>(300);
  const [projHorizonYears, setProjHorizonYears] = useState<number>(8);
  const [tab, setTab] = useState<TabId>("cockpit");
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: "ok" | "err"; msg: string } | null>(null);

  // Monthly variable C_m form
  const [depositInput, setDepositInput] = useState<string>("300");
  const [isBoursoMarketsFree, setIsBoursoMarketsFree] = useState<boolean>(false);
  const [selectedStrategy, setSelectedStrategy] = useState<"SERENITE" | "EQUILIBRE" | "DYNAMIQUE">("SERENITE");
  const [riskAcknowledged, setRiskAcknowledged] = useState<boolean>(false);

  // Checkbox selection state per proposedOrderId
  const [checkedOrders, setCheckedOrders] = useState<Record<number, boolean>>({});
  const [orderEdits, setOrderEdits] = useState<
    Record<
      number,
      {
        qty: string;
        priceEur: string;
        feeEur: string;
        tradeDate: string;
        settlementDate: string;
        emotionalTag: "CALME" | "PEUR" | "FOMO" | "IMPULSION";
        note: string;
      }
    >
  >({});

  // Emotional check-in form
  const [fear, setFear] = useState(3);
  const [euphoria, setEuphoria] = useState(4);
  const [impulse, setImpulse] = useState(2);
  const [emoNote, setEmoNote] = useState("");

  // Live Codex committee progress panel
  const [committeeProgress, setCommitteeProgress] = useState<{
    active: boolean;
    pct: number;
    logs: string[];
  }>({ active: false, pct: 0, logs: [] });

  // Settings form
  const [fredKey, setFredKey] = useState("");
  const [codexModel, setCodexModel] = useState("gpt-5.6-sol");
  const [selectedMd, setSelectedMd] = useState("agents/01-news-macro-analyst.md");
  const [fanAsset, setFanAsset] = useState<"wpea" | "cl2">("wpea");

  const showToast = (type: "ok" | "err", msg: string) => {
    setToast({ type, msg });
    setTimeout(() => setToast(null), 6000);
  };

  const fetchState = useCallback(async () => {
    try {
      const res = await fetch("/api/state", { cache: "no-store" });
      if (!res.ok) throw new Error("Impossible de charger l'état local.");
      const data = (await res.json()) as AppState;
      setState(data);
      if (typeof data.config.codex_model === "string") {
        setCodexModel(data.config.codex_model);
      }

      // Initialize editable defaults for open proposed orders
      const today = new Date().toISOString().slice(0, 10);
      setOrderEdits((prev) => {
        const next = { ...prev };
        for (const ord of data.proposedOrders) {
          if (!next[ord.id] && (ord.status === "PROPOSED" || ord.status === "PARTIALLY_EXECUTED")) {
            next[ord.id] = {
              qty: String(ord.proposed_qty - ord.filled_qty),
              priceEur: (ord.limit_price_micro / 1e6).toFixed(3),
              feeEur: (ord.estimated_fee_micro / 1e6).toFixed(2),
              tradeDate: today,
              settlementDate: today,
              emotionalTag: "CALME",
              note: "",
            };
          }
        }
        return next;
      });
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur chargement");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchState();
  }, [fetchState]);

  const handleSync = async () => {
    setBusyAction("sync");
    try {
      const res = await fetch("/api/sync", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erreur synchro");
      showToast(
        "ok",
        `Synchro OK : ${data.market.synced.length} tickers (${data.market.totalBars} bougies), ${data.macro.synced.length} séries macro (0 clé API), ${data.news.inserted} nouvelles actus (${data.news.totalInDb} en base).`
      );
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur synchro");
    } finally {
      setBusyAction(null);
    }
  };

  const handleComputePlan = async () => {
    setBusyAction("plan");
    try {
      const val = Number(depositInput.replace(",", "."));
      if (!Number.isFinite(val) || val < 0) throw new Error("Montant mensuel invalide.");
      const res = await fetch("/api/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          depositEur: val,
          isWpeaBoursoMarketsFree: isBoursoMarketsFree,
          strategyProfile: selectedStrategy,
          riskAcknowledged: selectedStrategy === "SERENITE" ? true : riskAcknowledged,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Erreur calcul plan");
      showToast("ok", `Plan calculé : ${data.plan.verdictLabel}`);
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur calcul plan");
    } finally {
      setBusyAction(null);
    }
  };

  const handleValidateCheckedOrders = async () => {
    const selectedIds = Object.entries(checkedOrders)
      .filter(([, v]) => v)
      .map(([k]) => Number(k));
    if (!selectedIds.length) {
      showToast("err", "Coche au moins un ordre avant de valider.");
      return;
    }

    setBusyAction("validate");
    try {
      let okCount = 0;
      for (const orderId of selectedIds) {
        const edit = orderEdits[orderId];
        if (!edit) continue;
        const res = await fetch("/api/orders/validate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            proposedOrderId: orderId,
            clientRequestId: `UI_CHECK_${orderId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
            actualQty: Number(edit.qty),
            actualUnitPriceEur: Number(edit.priceEur.replace(",", ".")),
            actualFeeEur: Number(edit.feeEur.replace(",", ".")),
            tradeDate: edit.tradeDate,
            settlementDate: edit.settlementDate,
            emotionalTag: edit.emotionalTag,
            note: edit.note || undefined,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(`Ordre #${orderId} : ${data.error}`);
        okCount++;
      }
      setCheckedOrders({});
      showToast("ok", `${okCount} ordre(s) validé(s) et inscrit(s) au Grand-Livre SQLite (partie double).`);
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur validation");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSkipOrder = async (orderId: number) => {
    const reason = window.prompt("Motif obligatoire pour ignorer / reporter cet ordre :");
    if (!reason || reason.trim().length < 3) return;
    setBusyAction(`skip-${orderId}`);
    try {
      const res = await fetch("/api/orders/skip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ proposedOrderId: orderId, reason }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showToast(
        data.circuitBreakerTriggered ? "err" : "ok",
        data.circuitBreakerTriggered
          ? "ALERTE CIRCUIT BREAKER : sortie de risque obligatoire ignorée !"
          : `Ordre #${orderId} marqué ignoré.`
      );
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunBacktest = async () => {
    setBusyAction("backtest");
    try {
      const res = await fetch("/api/backtest", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showToast(
        data.gatePassed ? "ok" : "err",
        data.gatePassed
          ? "GATE PHASE 0 FRANCHI : CL2 déverrouillé selon le protocole V6.2 !"
          : "Gate Phase 0 FERMÉ : CL2 reste verrouillé (100 % WPEA)."
      );
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur backtest");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunCommittee = async () => {
    setBusyAction("committee");
    setCommitteeProgress({ active: true, pct: 5, logs: ["Connexion au serveur Codex CLI local..."] });
    try {
      const res = await fetch("/api/committee", { method: "POST" });
      if (!res.ok || !res.body) throw new Error("Impossible d'ouvrir le flux SSE du Comité IA.");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finalResult: { usedFallback?: boolean; errorReason?: string } | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";

        for (const rawEv of events) {
          const lines = rawEv.split("\n");
          const evName = lines.find((l) => l.startsWith("event:"))?.slice(6).trim();
          const dataStr = lines.find((l) => l.startsWith("data:"))?.slice(5).trim();
          if (!evName || !dataStr) continue;
          const payload = JSON.parse(dataStr);

          if (evName === "progress") {
            setCommitteeProgress((prev) => ({
              active: true,
              pct: payload.pct ?? prev.pct,
              logs: [...prev.logs.slice(-6), payload.detail],
            }));
          } else if (evName === "result") {
            finalResult = payload;
          } else if (evName === "error") {
            throw new Error(payload.error || "Erreur Comité IA");
          }
        }
      }

      if (finalResult?.usedFallback) {
        showToast("err", `Mode repli : ${finalResult.errorReason ?? "vérifie Codex CLI"}`);
      } else {
        showToast("ok", "Comité IA Codex (gpt-5.6-sol) exécuté et archivé (SHA-256) !");
        setTab("studio");
      }
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur Comité IA");
    } finally {
      setBusyAction(null);
      setTimeout(() => setCommitteeProgress((p) => ({ ...p, active: false })), 4000);
    }
  };

  const handleBackup = async () => {
    setBusyAction("backup");
    try {
      const res = await fetch("/api/backup", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showToast("ok", `Backup WAL VACUUM INTO créé : ${data.backupPath}`);
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur backup");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveEmotion = async () => {
    setBusyAction("emotion");
    try {
      const res = await fetch("/api/emotions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fearScore: fear, euphoriaScore: euphoria, impulseScore: impulse, note: emoNote }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showToast(
        "ok",
        data.reflectionRecommended
          ? `Score ${data.weekKey} enregistré — PAUSE VOLONTAIRE RECOMMANDÉE (score ≥ 8/10).`
          : `Check-in émotionnel ${data.weekKey} enregistré.`
      );
      setEmoNote("");
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur check-in");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveSettings = async () => {
    setBusyAction("settings");
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fredApiKey: fredKey || undefined,
          codexModel,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      showToast("ok", "Paramètres enregistrés en base SQLite.");
      setFredKey("");
      await fetchState();
    } catch (e) {
      showToast("err", e instanceof Error ? e.message : "Erreur réglages");
    } finally {
      setBusyAction(null);
    }
  };

  if (loading || !state) {
    return (
      <div className="flex min-h-screen items-center justify-center text-slate-400">
        Chargement du Terminal PEA Alpha V6.5...
      </div>
    );
  }

  const todayIso = new Date().toISOString().slice(0, 10);
  const committeeDateIso = state.latestCommittee?.created_at?.slice(0, 10) ?? null;
  const isCommitteeFreshToday = committeeDateIso === todayIso;

  const phase0Passed = state.config.phase0_gate_passed === "1";
  const openOrders = state.proposedOrders.filter(
    (o) => o.status === "PROPOSED" || o.status === "PARTIALLY_EXECUTED" || o.status === "RESERVED"
  );
  const totalBookPositions = state.projection.positions.reduce((acc, p) => acc + p.bookValueMicro, 0);
  const totalPeaMicro =
    totalBookPositions +
    state.projection.cashCoreSettledMicro +
    state.projection.cashTacticalSettledMicro +
    state.projection.cashReservedMicro +
    state.projection.buyingPowerUnsettledMicro;

  const vix = state.market.latestPrices["^VIX"]?.close;
  const vix3m = state.market.latestPrices["^VIX3M"]?.close;
  const vixCanaryVal = state.radar?.canaries.find((c) => c.id === "vix")?.value ?? null;
  const vixRatio = vixCanaryVal ?? (vix && vix3m ? vix / vix3m : null);
  const macroMap = new Map(state.macroSeries.map((m) => [m.series_id, m.value]));
  const cnnFng = macroMap.get("CNN_FEAR_GREED");
  const cryptoFng = macroMap.get("CRYPTO_FEAR_GREED");
  const us10y = macroMap.get("US_10Y_YIELD");
  const hySpread = macroMap.get("US_HY_CREDIT_SPREAD");

  const tabs: Array<{ id: TabId; label: string; icon: React.ReactNode }> = [
    { id: "cockpit", label: "Cockpit & Checkboxes", icon: <CheckSquare className="h-4 w-4" /> },
    { id: "ledger", label: "Grand-Livre SQLite", icon: <Database className="h-4 w-4" /> },
    { id: "charts", label: "Graphiques & Signaux", icon: <LineChartIcon className="h-4 w-4" /> },
    { id: "news", label: "Radar Actus & Macro", icon: <Newspaper className="h-4 w-4" /> },
    { id: "backtest", label: "Phase 0 & Shadow Lab", icon: <FlaskConical className="h-4 w-4" /> },
    { id: "studio", label: "Comité IA & Studio .md", icon: <Bot className="h-4 w-4" /> },
  ];

  // Beginner AI Guide per tab (uses fresh Codex AI output when available, else live-data beginner French fallback)
  const smaRatioText = state.market.regime.ratio ? state.market.regime.ratio.toFixed(2) : "—";
  const rv20PctText = state.market.regime.rv20Annualized
    ? `${(state.market.regime.rv20Annualized * 100).toFixed(1)} %`
    : "—";
  const wpeaPriceText = `${state.market.wpeaPrice.toFixed(2)} €`;
  const wf20CovText = state.calibration?.walkForward20d
    ? `${(state.calibration.walkForward20d.coverage80 * 100).toFixed(0)} %`
    : "—";
  const shadowDec = state.latestCommittee?.parsedOutput?.shadow_overlay?.shadow_decision ?? null;
  const shadowLabelFr =
    shadowDec === "GO_PLEIN"
      ? "Serein (GO plein)"
      : shadowDec === "GO_PRUDENT"
        ? "Prudent (GO prudent)"
        : shadowDec === "WAIT_CHOC_ACTU"
          ? "Prudence actus (Attente simulée)"
          : "Non lancé";

  const fallbackPageGuides: Record<TabId, { title: string; body: string }> = {
    cockpit: {
      title: "Comprendre le Cockpit (ton écran principal)",
      body: `Ici, UNE SEULE règle décide vraiment : le bandeau officiel « ${state.radar?.dailyBanner.actionBadge ?? "Protocole Mécanique"} ». L'encadré « Shadow IA » (${shadowLabelFr}) est juste un cahier d'essai où l'IA teste ses propres avis : il n'a JAMAIS le droit de contredire ou bloquer ton achat officiel. Tu saisis simplement ton versement du mois, tu coches tes ordres une fois passés sur BoursoBank, et l'app met tes comptes à jour.`,
    },
    ledger: {
      title: "Comprendre le Grand-Livre SQLite (ta comptabilité anti-erreur)",
      body: `Ton PEA vaut actuellement ${fmtEur(totalPeaMicro)} comptablement. Cette page fonctionne exactement comme un relevé bancaire infalsifiable (« partie double » : chaque euro qui sort des espèces entre dans un ETF ou en frais, donc Débits = Crédits au centime près). Tu n'as rien à modifier ici : c'est ton archive de preuve et d'historique.`,
    },
    charts: {
      title: "Comprendre les Graphiques, le Cône Futur & les 5 Canaris",
      body: `Le Cône Probabiliste (WPEA à ${wpeaPriceText}) montre la météo des prix possibles sur 20 séances (P10 = scénario bas, P50 = scénario central, P90 = scénario haut) : ce n'est pas une boule de cristal, mais un outil pour savoir s'il vaut mieux acheter aujourd'hui ou attendre quelques jours dans le mois. En dessous, le feu SMA 200 (ratio ${smaRatioText}, seuil de danger ≤ 0,98) vérifie si la tendance long terme reste saine, et les 5 Canaris surveillent les signaux d'alerte cachés des gros investisseurs.`,
    },
    news: {
      title: "Comprendre le Radar Actus & Chiffres Macro",
      body: `La bourse réagit aux taux d'intérêt (US 10Y : ${us10y !== undefined ? `${us10y.toFixed(2)} %` : "—"}) et à la psychologie des investisseurs (CNN Fear & Greed : ${cnnFng !== undefined ? `${cnnFng}/100` : "—"}). Cette page sépare le simple « BRUIT » médiatique (qui fait peur pour rien) de la « VOLATILITÉ » et des vrais « CHOCS STRUCTURELS ». Retiens la règle d'or : les gros titres du jour ne changent jamais ton plan mensuel tout seuls.`,
    },
    backtest: {
      title: "Comprendre Phase 0, l'Auto-Audit (V6.5) & l'Arène ML",
      body: `Cette page est le laboratoire scientifique de ton app. 1) L'Auto-Audit vérifie si nos cônes probabilistes passés avaient raison (couverture réelle J+20 : ${wf20CovText} pour une cible de 80 %) et ajuste la prudence automatiquement. 2) L'Arène Shadow fait concourir 3 cerveaux (Mécanique, Machine Learning, Codex IA) en mode simulateur pur pour voir honnêtement qui se trompe le moins. 3) Le Gate Phase 0 vérifie sur 10+ ans si l'ETF levier CL2 (×2) mérite d'être déverrouillé.`,
    },
    studio: {
      title: "Comprendre le Comité IA & pourquoi Shadow peut différer du Cockpit",
      body: `Quand tu cliques sur « Lancer Comité Codex », 4 agents IA lisent tes actus, tes chiffres (RV20 : ${rv20PctText}) et tes émotions. Attention : l'Agent 04 « Shadow Overlay » (${shadowLabelFr}) note son avis personnel dans un cahier de test pour qu'on mesure sa précision dans le temps — il peut être plus prudent que le feu VERT officiel du Cockpit sans que ce soit une contradiction : c'est toujours le Cockpit qui décide !`,
    },
  };

  const aiPageGuideText =
    isCommitteeFreshToday && state.latestCommittee?.parsedOutput?.page_guides?.[tab]
      ? state.latestCommittee.parsedOutput.page_guides[tab]
      : null;

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      {/* Header */}
      <header className="mb-6 flex flex-col gap-4 border-b border-slate-800 pb-5 md:flex-row md:items-center md:justify-between">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-bold tracking-tight text-white">PEA ALPHA V6.5</h1>
            <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-semibold text-emerald-300">
              BoursoBank • 10/06/2024 → 5 ans : 10/06/2029
            </span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${
                state.projection.invariantBalanced
                  ? "border border-sky-500/40 bg-sky-500/10 text-sky-300"
                  : "border border-red-500/40 bg-red-500/10 text-red-300"
              }`}
            >
              {state.projection.invariantBalanced ? "Partie Double OK" : "ERREUR COMPTABLE"}
            </span>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Protocole High-Octane Lifecycle co-signé 20/20 • 40 k€ apport appartement 100 % hors périmètre
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-xs">
            <button
              onClick={() => setViewMode("essential")}
              className={`rounded-md px-3 py-1.5 font-semibold transition ${
                viewMode === "essential" ? "bg-emerald-600 text-white shadow" : "text-slate-400 hover:text-white"
              }`}
            >
              Mode Essentiel
            </button>
            <button
              onClick={() => setViewMode("expert")}
              className={`rounded-md px-3 py-1.5 font-semibold transition ${
                viewMode === "expert" ? "bg-blue-600 text-white shadow" : "text-slate-400 hover:text-white"
              }`}
            >
              Mode Expert (6 onglets)
            </button>
          </div>
          <button
            onClick={handleSync}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${busyAction === "sync" ? "animate-spin" : ""}`} />
            Synchroniser Marché & Actus
          </button>
          <button
            onClick={handleRunCommittee}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-2 rounded-lg border border-indigo-500/50 bg-indigo-600/20 px-3.5 py-2 text-xs font-medium text-indigo-200 hover:bg-indigo-600/30 disabled:opacity-50"
          >
            <Bot className="h-3.5 w-3.5" />
            {busyAction === "committee" ? "Codex en cours..." : "Lancer Comité Codex"}
          </button>
          <button
            onClick={handleBackup}
            disabled={busyAction !== null}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" />
            Backup SQLite
          </button>
        </div>
      </header>

      {/* Live Codex Progress Panel */}
      {committeeProgress.active && (
        <div className="mb-5 rounded-xl border border-indigo-500/50 bg-indigo-950/30 p-4">
          <div className="flex items-center justify-between text-xs font-semibold text-indigo-200">
            <span className="flex items-center gap-2">
              <RefreshCw className="h-3.5 w-3.5 animate-spin text-indigo-400" />
              Comité IA Codex en cours d&apos;exécution...
            </span>
            <span className="font-mono">{committeeProgress.pct} %</span>
          </div>
          <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
            <div
              className="h-full rounded-full bg-indigo-500 transition-all duration-500"
              style={{ width: `${committeeProgress.pct}%` }}
            />
          </div>
          <div className="mt-2.5 space-y-1 font-mono text-[11px] text-slate-300">
            {committeeProgress.logs.map((line, i) => (
              <div key={i} className="truncate">
                → {line}
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Toast */}
      {toast && (
        <div
          className={`mb-5 flex items-center justify-between rounded-xl border px-4 py-3 text-sm ${
            toast.type === "ok"
              ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
              : "border-red-500/40 bg-red-500/10 text-red-200"
          }`}
        >
          <span>{toast.msg}</span>
          <button onClick={() => setToast(null)} className="text-xs opacity-70 hover:opacity-100">
            Fermer
          </button>
        </div>
      )}

      {/* MODE ESSENTIEL (DÉBUTANT) — Clean, visual, zero wall of text, answers all 5 key questions */}
      {viewMode === "essential" && state.radar && (() => {
        const isGoToday = state.radar.dailyBanner.tone === "GREEN";
        const aiBrief = isCommitteeFreshToday
          ? state.latestCommittee?.parsedOutput?.beginner_daily_briefing
          : undefined;
        const totalPeaEur = Math.max(0, Math.round(totalPeaMicro / 1e6));
        const simComp = (rate: number, yrs: number) => {
          const r = rate / 12;
          let b = totalPeaEur;
          for (let m = 0; m < yrs * 12; m++) b = b * (1 + r) + projMonthlyEur;
          return Math.round(b);
        };
        const totalPocket = Math.round(totalPeaEur + projMonthlyEur * 12 * projHorizonYears);
        const centralEst = simComp(0.08, projHorizonYears);
        const centralGain = Math.max(0, centralEst - totalPocket);
        const choiceACentral = simComp(0.08, projHorizonYears);
        const choiceAGain = Math.max(0, choiceACentral - totalPocket);
        const choiceMidCentral = simComp(0.10, projHorizonYears);
        const choiceMidGain = Math.max(0, choiceMidCentral - totalPocket);
        const choiceBCentral = simComp(0.12, projHorizonYears);
        const choiceBGain = Math.max(0, choiceBCentral - totalPocket);
        const isMarketCalmForLeverage =
          state.market.regime.regime === "GREEN" &&
          (state.market.regime.rv20Annualized ?? 0.3) < 0.22 &&
          (vixRatio ?? 1.0) < 0.96;
        const isMarketModerate =
          state.market.regime.regime === "GREEN" &&
          (state.market.regime.rv20Annualized ?? 0.3) < 0.27 &&
          (vixRatio ?? 1.0) < 0.99;
        const recommendedChoice: "A" | "M" | "B" = isMarketCalmForLeverage
          ? "B"
          : isMarketModerate
            ? "M"
            : "A";
        const normalDipA = Math.round(projMonthlyEur * 0.1);
        const crashDipA = Math.round(projMonthlyEur * 0.34);
        const normalDipMid = Math.round(projMonthlyEur * 0.14);
        const crashDipMid = Math.round(projMonthlyEur * 0.38);
        const normalDipB = Math.round(projMonthlyEur * 0.18);
        const crashDipB = Math.round(projMonthlyEur * 0.42);
        const winProbPct =
          projHorizonYears <= 1 ? 73 : projHorizonYears <= 3 ? 83 : projHorizonYears <= 5 ? 90 : projHorizonYears <= 9 ? 94 : 97;
        const activeFan = state.intraMonth?.wpea;

        return (
          <div className="space-y-6">
            {/* 1. HERO: J'ACHÈTE AUJOURD'HUI ? + SINON C'EST QUAND ? */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <div
                className={`rounded-2xl border p-6 lg:col-span-2 ${
                  isGoToday
                    ? "border-emerald-500/40 bg-gradient-to-br from-emerald-950/40 to-slate-900"
                    : "border-amber-500/40 bg-gradient-to-br from-amber-950/30 to-slate-900"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Question 1 — Est-ce que j&apos;investis aujourd&apos;hui ?
                  </span>
                  <span
                    className={`rounded-full px-3 py-1 text-xs font-bold ${
                      isGoToday ? "bg-emerald-500/20 text-emerald-300" : "bg-amber-500/20 text-amber-300"
                    }`}
                  >
                    {isGoToday ? "OUI — FEU VERT" : "ATTENDRE"}
                  </span>
                </div>

                <h2 className="mt-3 text-xl font-bold text-white sm:text-2xl">
                  {state.radar.dailyBanner.oneSentence}
                </h2>
                <p className="mt-2 text-sm text-slate-300">
                  {state.radar.dailyBanner.subNote}
                </p>

                {/* 3 simple visual gauges */}
                <div className="mt-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Tendance long terme</div>
                    <div
                      className={`mt-0.5 text-sm font-bold ${
                        state.market.regime.regime === "GREEN" ? "text-emerald-400" : "text-red-400"
                      }`}
                    >
                      {state.market.regime.regime === "GREEN" ? "Haussière (Saine)" : "Baissière (Prudence)"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Humeur du marché</div>
                    <div className="mt-0.5 text-sm font-bold text-white">
                      {cnnFng !== undefined
                        ? cnnFng <= 30
                          ? `Peur (${cnnFng}/100)`
                          : cnnFng >= 70
                            ? `Euphorie (${cnnFng}/100)`
                            : `Neutre (${cnnFng}/100)`
                        : "—"}
                    </div>
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Ton PEA actuel</div>
                    <div className="mt-0.5 text-sm font-bold text-sky-300">{fmtEur(totalPeaMicro)}</div>
                  </div>
                </div>

                {/* Collapsible "Pourquoi ? + Leçon du jour" to eliminate wall of text */}
                <div className="mt-4 border-t border-slate-800/80 pt-3">
                  <button
                    onClick={() => setShowWhyDetails((v) => !v)}
                    className="inline-flex items-center gap-2 text-xs font-semibold text-sky-300 hover:text-sky-200"
                  >
                    <BookOpen className="h-3.5 w-3.5" />
                    {showWhyDetails
                      ? "Masquer le détail & la leçon bourse du jour"
                      : "Comprendre POURQUOI + lire la leçon bourse du jour (1 min)"}
                  </button>

                  {showWhyDetails && (
                    <div className="mt-3 space-y-3">
                      {aiBrief?.market_lesson_of_the_day && (
                        <div className="rounded-xl border border-sky-500/30 bg-sky-950/20 p-3.5">
                          <div className="text-xs font-bold text-sky-300">La leçon bourse du jour (IA)</div>
                          <p className="mt-1 text-xs leading-relaxed text-slate-200">
                            {aiBrief.market_lesson_of_the_day}
                          </p>
                        </div>
                      )}
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                          <div className="text-xs font-bold text-amber-300">
                            {aiBrief?.why_not_today_title ?? state.radar.dailyBanner.whyNotTodayTitle}
                          </div>
                          <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-slate-300">
                            {(aiBrief?.why_not_today_points ?? state.radar.dailyBanner.whyNotTodayReasons)
                              .slice(0, 3)
                              .map((p, i) => (
                                <li key={i}>{p}</li>
                              ))}
                          </ul>
                        </div>
                        <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                          <div className="text-xs font-bold text-emerald-300">
                            {aiBrief?.why_target_day_title ?? state.radar.dailyBanner.whyTargetDayTitle}
                          </div>
                          <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-slate-300">
                            {(aiBrief?.why_target_day_points ?? state.radar.dailyBanner.whyTargetDayReasons)
                              .slice(0, 3)
                              .map((p, i) => (
                                <li key={i}>{p}</li>
                              ))}
                          </ul>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Card Right: QUAND INVESTIR ? */}
              <div className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/90 p-6">
                <div>
                  <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Question 2 — C&apos;est quand le meilleur créneau ?
                  </span>
                  <div className="mt-3 text-lg font-bold capitalize text-white">
                    {state.schedule?.nextBuyWindow.dateLabel ?? "Prochaine séance pleine"}
                  </div>
                  <div className="mt-1 inline-block rounded-lg bg-emerald-500/15 px-2.5 py-1 text-xs font-bold text-emerald-300">
                    {state.schedule?.nextBuyWindow.timeWindow ?? "15h45 – 17h15"}
                  </div>
                  <p className="mt-3 text-xs leading-relaxed text-slate-300">
                    Entre 15h45 et 17h15, <strong>Paris et New York sont ouverts ensemble</strong> : tu paies moins
                    d&apos;écart de prix caché (*spread*) sur BoursoBank.
                  </p>
                </div>

                <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="text-[11px] font-semibold text-indigo-300">Prochain rendez-vous de suivi</div>
                  <div className="mt-0.5 font-bold capitalize text-white">
                    {state.schedule?.nextSync.dateLabel ?? "Dans quelques séances"}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400">
                    Reviens à cette date cliquer sur « Synchroniser ».
                  </div>
                </div>
              </div>
            </div>

            {/* 2. PASSER MON ACHAT DU MOIS (SIMPLE & RAPIDE) */}
            <div className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Question 3 — Combien j&apos;achète ce mois-ci sur BoursoBank ?
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Minimum BoursoBank : 200 € par ordre ETF. Ton apport appartement (40 k€) reste 100 % protégé hors PEA.
                  </p>
                </div>
                <div className="flex gap-1.5">
                  {[200, 300, 500].map((amt) => (
                    <button
                      key={amt}
                      onClick={() => {
                        setDepositInput(String(amt));
                        setProjMonthlyEur(amt);
                      }}
                      className={`rounded-lg px-2.5 py-1 text-xs font-semibold ${
                        depositInput === String(amt)
                          ? "bg-blue-600 text-white"
                          : "border border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800"
                      }`}
                    >
                      {amt} €
                    </button>
                  ))}
                </div>
              </div>

              {/* Strategy quick selector synced with the 3 interactive cards below */}
              <div className="mt-4 flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
                <span className="font-semibold text-slate-300">Stratégie choisie pour CE versement :</span>
                {(
                  [
                    { id: "SERENITE", label: "1. Sérénité (100 % WPEA)", cls: "bg-emerald-600 text-white" },
                    { id: "EQUILIBRE", label: "2. Équilibré (70/30 — 1,30x)", cls: "bg-sky-600 text-white" },
                    { id: "DYNAMIQUE", label: "3. Dynamique (40/60 — 1,60x)", cls: "bg-purple-600 text-white" },
                  ] as const
                ).map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      setSelectedStrategy(s.id);
                      if (s.id === "SERENITE") setRiskAcknowledged(false);
                    }}
                    className={`rounded-lg px-3 py-1.5 font-semibold transition ${
                      selectedStrategy === s.id
                        ? s.cls
                        : "border border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800"
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
                <span className="text-[11px] text-slate-400">
                  (Flux neuf uniquement : changer de profil ne vend jamais tes parts existantes)
                </span>
              </div>

              {selectedStrategy !== "SERENITE" && (
                <label className="mt-3 flex cursor-pointer items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-950/20 px-3 py-2 text-xs text-amber-200">
                  <input
                    type="checkbox"
                    checked={riskAcknowledged}
                    onChange={(e) => setRiskAcknowledged(e.target.checked)}
                    className="h-4 w-4 accent-amber-500"
                  />
                  J&apos;accepte un risque de baisse temporaire jusqu&apos;à -38 % sans paniquer ni vendre (plafonné
                  automatiquement par le Glidepath A/B/C).
                </label>
              )}

              <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
                <div>
                  <label className="block text-xs font-medium text-slate-300">Ton budget du mois (€)</label>
                  <input
                    type="number"
                    min={0}
                    step="10"
                    value={depositInput}
                    onChange={(e) => {
                      setDepositInput(e.target.value);
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 50 && v <= 2000) setProjMonthlyEur(v);
                    }}
                    className="mt-1 w-40 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <label className="flex items-center gap-2 pb-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={isBoursoMarketsFree}
                    onChange={(e) => setIsBoursoMarketsFree(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-600 bg-slate-900"
                  />
                  WPEA à 0 € de frais BoursoMarkets
                </label>
                <button
                  onClick={handleComputePlan}
                  disabled={busyAction !== null}
                  className="rounded-lg bg-emerald-600 px-5 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  {busyAction === "plan" ? "Calcul..." : "Calculer mes parts exactes"}
                </button>
              </div>

              {openOrders.length > 0 && (
                <div className="mt-4 space-y-2.5 border-t border-slate-800 pt-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-emerald-300">
                      Ordres prêts à passer sur BoursoBank (coche puis valide une fois exécutés) :
                    </span>
                    <button
                      onClick={handleValidateCheckedOrders}
                      disabled={busyAction !== null}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-500"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      Valider les lignes cochées
                    </button>
                  </div>
                  {openOrders.map((ord) => (
                    <label
                      key={ord.id}
                      className="flex cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs"
                    >
                      <span className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          checked={Boolean(checkedOrders[ord.id])}
                          onChange={(e) =>
                            setCheckedOrders((prev) => ({ ...prev, [ord.id]: e.target.checked }))
                          }
                          className="h-4 w-4 accent-blue-500"
                        />
                        <span className="font-bold text-white">
                          {ord.action === "BUY" ? "ACHETER" : "VENDRE"} {ord.proposed_qty - ord.filled_qty} × {ord.ticker}
                        </span>
                        <span className="text-slate-400">
                          Limite conseillée : {(ord.limit_price_micro / 1e6).toFixed(3)} € ({ord.execution_window})
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => handleSkipOrder(ord.id)}
                        className="text-[11px] text-slate-400 hover:text-red-300"
                      >
                        Reporter
                      </button>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {/* 3. CHOIX A vs CHOIX B — COMPARATEUR VISUEL SELON LA MÉTÉO DU MARCHÉ */}
            <div className="rounded-2xl border border-indigo-500/30 bg-slate-900/80 p-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Tes 3 Choix d&apos;Investissement (Sérénité • Équilibré / Moyenne • Dynamique)
                  </h3>
                  <p className="mt-1 text-xs text-slate-300">
                    Météo du jour : tendance{" "}
                    <strong className={state.market.regime.regime === "GREEN" ? "text-emerald-300" : "text-red-300"}>
                      {state.market.regime.regime === "GREEN" ? "VERTE" : "ROUGE"}
                    </strong>{" "}
                    • volatilité RV20 à <strong className="text-white">{rv20PctText}</strong> →{" "}
                    <strong className="text-emerald-300">
                      {recommendedChoice === "A"
                        ? "Choix A (Sérénité WPEA) conseillé aujourd'hui car la volatilité est encore nerveuse."
                        : recommendedChoice === "M"
                          ? "Marché modéré : le Choix Équilibré (Moyenne 1,30x) offre un bon compromis."
                          : "Marché calme : Choix Dynamique (Glidepath 1,60x) envisageable si tu acceptes plus de secousses."}
                    </strong>
                  </p>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-slate-400">Simulé sur :</span>
                  <strong className="rounded bg-slate-800 px-2 py-1 text-white">
                    {projMonthlyEur} €/mois × {projHorizonYears} ans
                  </strong>
                </div>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
                {/* CHOIX A */}
                <div
                  onClick={() => {
                    setSelectedStrategy("SERENITE");
                    setRiskAcknowledged(false);
                  }}
                  className={`cursor-pointer rounded-xl border p-4 transition ${
                    selectedStrategy === "SERENITE"
                      ? "border-emerald-400 bg-emerald-950/25 ring-2 ring-emerald-500/40"
                      : recommendedChoice === "A"
                        ? "border-emerald-500/50 bg-emerald-950/10 hover:border-emerald-400"
                        : "border-slate-800 bg-slate-950/60 hover:border-slate-600"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-bold text-white">1. Sérénité (100 % WPEA ×1)</span>
                    <span className="rounded-full bg-emerald-500/20 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300">
                      {selectedStrategy === "SERENITE"
                        ? "✓ SÉLECTIONNÉ"
                        : recommendedChoice === "A"
                          ? "CONSEILLÉ AUJOURD'HUI"
                          : "CLIQUER POUR CHOISIR"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    1 400 entreprises mondiales, zéro levier. Moyenne simulée : +8 %/an (historique 17 ans : +12,8 %/an).
                  </p>
                  <div className="mt-3">
                    <StrategyChoiceChart
                      initialCapitalEur={totalPeaEur}
                      monthlyDepositEur={projMonthlyEur}
                      horizonYears={projHorizonYears}
                      rates={{ prudent: 0.04, central: 0.08, optimiste: 0.11 }}
                      accentColor="#10b981"
                    />
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                      <div className="text-[10px] text-slate-400">Moyenne estimée ({projHorizonYears} ans)</div>
                      <div className="font-bold text-emerald-300">
                        {fmtNumEur(choiceACentral)} <span className="text-[11px]">(+{fmtNumEur(choiceAGain)})</span>
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                      <div className="text-[10px] text-slate-400">Risque sur {projMonthlyEur} €</div>
                      <div className="font-bold text-amber-300">
                        Normal : -{normalDipA} € • Krach : -{crashDipA} €
                      </div>
                    </div>
                  </div>
                </div>

                {/* CHOIX ÉQUILIBRÉ (MOYENNE) */}
                <div
                  onClick={() => setSelectedStrategy("EQUILIBRE")}
                  className={`cursor-pointer rounded-xl border p-4 transition ${
                    selectedStrategy === "EQUILIBRE"
                      ? "border-sky-400 bg-sky-950/25 ring-2 ring-sky-500/40"
                      : recommendedChoice === "M"
                        ? "border-sky-500/50 bg-sky-950/10 hover:border-sky-400"
                        : "border-slate-800 bg-slate-950/60 hover:border-slate-600"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-bold text-white">2. Équilibré / Moyenne (70 % WPEA / 30 % CL2)</span>
                    <span className="rounded-full bg-sky-500/20 px-2.5 py-0.5 text-[10px] font-bold text-sky-300">
                      {selectedStrategy === "EQUILIBRE"
                        ? "✓ SÉLECTIONNÉ"
                        : recommendedChoice === "M"
                          ? "CONSEILLÉ AUJOURD'HUI"
                          : "CLIQUER POUR CHOISIR"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    Le juste milieu : un peu de moteur ×2 pour booster le rendement sans subir toutes les secousses. Moyenne simulée : +10 %/an.
                  </p>
                  <div className="mt-3">
                    <StrategyChoiceChart
                      initialCapitalEur={totalPeaEur}
                      monthlyDepositEur={projMonthlyEur}
                      horizonYears={projHorizonYears}
                      rates={{ prudent: 0.04, central: 0.10, optimiste: 0.14 }}
                      accentColor="#38bdf8"
                    />
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                      <div className="text-[10px] text-slate-400">Moyenne estimée ({projHorizonYears} ans)</div>
                      <div className="font-bold text-sky-300">
                        {fmtNumEur(choiceMidCentral)} <span className="text-[11px]">(+{fmtNumEur(choiceMidGain)})</span>
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                      <div className="text-[10px] text-slate-400">Risque sur {projMonthlyEur} €</div>
                      <div className="font-bold text-amber-300">
                        Normal : -{normalDipMid} € • Krach : -{crashDipMid} €
                      </div>
                    </div>
                  </div>
                </div>

                {/* CHOIX B */}
                <div
                  onClick={() => setSelectedStrategy("DYNAMIQUE")}
                  className={`cursor-pointer rounded-xl border p-4 transition ${
                    selectedStrategy === "DYNAMIQUE"
                      ? "border-purple-400 bg-purple-950/25 ring-2 ring-purple-500/40"
                      : recommendedChoice === "B"
                        ? "border-purple-500/50 bg-purple-950/10 hover:border-purple-400"
                        : "border-slate-800 bg-slate-950/60 hover:border-slate-600"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-bold text-white">
                      3. Dynamique (Glidepath 40 % WPEA / 60 % CL2)
                    </span>
                    <span className="rounded-full bg-purple-500/20 px-2.5 py-0.5 text-[10px] font-bold text-purple-300">
                      {selectedStrategy === "DYNAMIQUE"
                        ? "✓ SÉLECTIONNÉ"
                        : recommendedChoice === "B"
                          ? "ENVISAGEABLE AUJOURD'HUI"
                          : "CLIQUER POUR CHOISIR"}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    Plus gros potentiel (historique 17 ans : +17,2 %/an, moyenne simulée : +12 %/an). Le levier baisse tout seul passé 10 k€.
                  </p>
                  <div className="mt-3">
                    <StrategyChoiceChart
                      initialCapitalEur={totalPeaEur}
                      monthlyDepositEur={projMonthlyEur}
                      horizonYears={projHorizonYears}
                      rates={{ prudent: 0.04, central: 0.12, optimiste: 0.17 }}
                      accentColor="#a855f7"
                    />
                  </div>
                  <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                      <div className="text-[10px] text-slate-400">Moyenne estimée ({projHorizonYears} ans)</div>
                      <div className="font-bold text-purple-300">
                        {fmtNumEur(choiceBCentral)} <span className="text-[11px]">(+{fmtNumEur(choiceBGain)})</span>
                      </div>
                    </div>
                    <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-2.5">
                      <div className="text-[10px] text-slate-400">Risque sur {projMonthlyEur} €</div>
                      <div className="font-bold text-red-300">
                        Normal : -{normalDipB} € • Krach : -{crashDipB} €
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              {/* AVIS PERSONNALISÉ VU TON VÉCU + PROJECTION RÉALISTE 1 AN, 2 ANS, 3 ANS, 5 ANS, 10 ANS */}
              {(() => {
                const cl2BookEur =
                  state.projection.positions
                    .filter((p) => p.isin === "FR0010755611")
                    .reduce((acc, p) => acc + p.bookValueMicro, 0) / 1e6;
                const currentCl2Pct = totalPeaEur > 0 ? Math.round((cl2BookEur / totalPeaEur) * 100) : 0;
                const execCount = state.recentExecutions.length;
                const latestEmo = state.emotionalCheckins[0] ?? null;
                const maxEmoScore = latestEmo
                  ? Math.max(latestEmo.fear_score, latestEmo.euphoria_score, latestEmo.impulse_score)
                  : null;
                const rv20Val = state.market.regime.rv20Annualized ?? 0.25;
                const codexDropProb =
                  state.latestCommittee?.parsedOutput?.shadow_overlay?.prob_drop_3pct_10d !== undefined
                    ? Math.round(state.latestCommittee.parsedOutput.shadow_overlay.prob_drop_3pct_10d * 100)
                    : null;
                const mechDropProb = state.calibration?.arenaWorld
                  ? Math.round(state.calibration.arenaWorld.latestProbMechanical * 100)
                  : null;

                // Honest verdict based on user history + live market + emotional state
                const isChoiceAligned =
                  (selectedStrategy === "SERENITE" && recommendedChoice === "A") ||
                  (selectedStrategy === "EQUILIBRE" && recommendedChoice === "M") ||
                  (selectedStrategy === "DYNAMIQUE" && recommendedChoice === "B");

                const verdictTone: "GOOD" | "OK" | "CAUTION" =
                  selectedStrategy === "SERENITE"
                    ? "GOOD"
                    : maxEmoScore !== null && maxEmoScore >= 7
                      ? "CAUTION"
                      : isChoiceAligned
                        ? "GOOD"
                        : selectedStrategy === "EQUILIBRE"
                          ? "OK"
                          : "CAUTION";

                const verdictTitle =
                  verdictTone === "GOOD"
                    ? "BON CHOIX — Cohérent avec ton vécu et la météo du marché"
                    : verdictTone === "OK"
                      ? "CHOIX ACCEPTABLE — Bon compromis si tu restes calme sur 3–5+ ans"
                      : "CHOIX AUDACIEUX — Marché nerveux aujourd'hui, garde bien tes nerfs";

                const strategyName =
                  selectedStrategy === "SERENITE"
                    ? "1. Sérénité (100 % WPEA ×1)"
                    : selectedStrategy === "EQUILIBRE"
                      ? "2. Équilibré / Moyenne (70 % WPEA / 30 % CL2)"
                      : "3. Dynamique (40 % WPEA / 60 % CL2)";

                // Realistic rates per chosen strategy (Low = tough market / high vol, Central = prudent average, High = 17y backtest trend)
                const rateSet =
                  selectedStrategy === "SERENITE"
                    ? { low: -0.02, lowLong: 0.04, central: 0.08, high: 0.125 }
                    : selectedStrategy === "EQUILIBRE"
                      ? { low: -0.06, lowLong: 0.045, central: 0.10, high: 0.145 }
                      : { low: -0.10, lowLong: 0.05, central: 0.12, high: 0.17 };

                const simPath = (annualRate: number, years: number) => {
                  const r = annualRate / 12;
                  let b = totalPeaEur;
                  for (let m = 0; m < years * 12; m++) b = Math.max(0, b * (1 + r) + projMonthlyEur);
                  return Math.round(b);
                };

                const horizons = [
                  { yrs: 1, label: "Dans 1 an", prob: selectedStrategy === "SERENITE" ? 73 : selectedStrategy === "EQUILIBRE" ? 70 : 67 },
                  { yrs: 2, label: "Dans 2 ans", prob: selectedStrategy === "SERENITE" ? 79 : selectedStrategy === "EQUILIBRE" ? 76 : 73 },
                  { yrs: 3, label: "Dans 3 ans (Cap PEA 2029)", prob: selectedStrategy === "SERENITE" ? 84 : selectedStrategy === "EQUILIBRE" ? 82 : 79 },
                  { yrs: 5, label: "Dans 5 ans", prob: selectedStrategy === "SERENITE" ? 90 : selectedStrategy === "EQUILIBRE" ? 88 : 86 },
                  { yrs: 10, label: "Dans 10 ans", prob: selectedStrategy === "SERENITE" ? 97 : selectedStrategy === "EQUILIBRE" ? 96 : 95 },
                ];

                return (
                  <div className="mt-5 rounded-xl border border-sky-500/35 bg-slate-950/75 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-bold text-sky-300">
                        <Bot className="h-4 w-4" />
                        Avis personnalisé sur ton choix : {strategyName}
                      </div>
                      <span
                        className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                          verdictTone === "GOOD"
                            ? "bg-emerald-500/20 text-emerald-300"
                            : verdictTone === "OK"
                              ? "bg-sky-500/20 text-sky-300"
                              : "bg-amber-500/20 text-amber-300"
                        }`}
                      >
                        {verdictTitle}
                      </span>
                    </div>

                    <div className="mt-3 grid grid-cols-1 gap-2.5 text-xs md:grid-cols-3">
                      <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                        <div className="font-semibold text-slate-200">1. Ton vécu actuel</div>
                        <p className="mt-1 leading-relaxed text-slate-400">
                          Tu as <strong className="text-white">{fmtNumEur(totalPeaEur)}</strong> sur ton PEA (
                          {execCount} ordre(s) validé(s), <strong>{currentCl2Pct} %</strong> en levier CL2).{" "}
                          {totalPeaEur < 2000
                            ? "Avec un petit capital au départ, chaque versement mensuel pèse lourd : c'est la phase idéale pour apprendre sereinement."
                            : "Ton capital commence à compter : garde bien le cap sans jamais vendre dans la panique."}
                        </p>
                      </div>
                      <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                        <div className="font-semibold text-slate-200">2. Face au marché &amp; pronostics du jour</div>
                        <p className="mt-1 leading-relaxed text-slate-400">
                          Tendance <strong>{state.market.regime.regime === "GREEN" ? "VERTE" : "ROUGE"}</strong>,
                          volatilité RV20 à <strong>{rv20PctText}</strong>
                          {mechDropProb !== null ? `, risque court terme (-3 % / 10j) estimé à ${mechDropProb} %` : ""}
                          {codexDropProb !== null ? ` (${codexDropProb} % selon Codex)` : ""}.{" "}
                          {selectedStrategy === "SERENITE"
                            ? "WPEA encaisse ces secousses sans aucun frottement de levier."
                            : rv20Val >= 0.25
                              ? "Avec cette nervosité, attends-toi à des variations rapides si tu mets du CL2 aujourd'hui."
                              : "Le climat est suffisamment sain pour absorber un levier contrôlé sur flux neuf."}
                        </p>
                      </div>
                      <div className="rounded-lg border border-slate-800 bg-slate-900/70 p-3">
                        <div className="font-semibold text-slate-200">3. Conseil honnête</div>
                        <p className="mt-1 leading-relaxed text-slate-400">
                          {selectedStrategy === "SERENITE"
                            ? "Excellent choix pour dormir tranquille : tu profites de la peur ambiante (prix raisonnables) sans risque de levier."
                            : selectedStrategy === "EQUILIBRE"
                              ? "Très bon juste milieu si tu investis au moins 300–400 €/mois et acceptes de ne pas toucher à cet argent avant 5 ans."
                              : "Gros potentiel long terme (+17 %/an sur 17 ans réels), mais uniquement si voir -15 % ou -30 % temporaires ne te fait pas vendre."}
                        </p>
                      </div>
                    </div>

                    {/* Tableau réaliste 1 an, 2 ans, 3 ans, 5 ans, 10 ans */}
                    <div className="mt-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-semibold text-white">
                          Si tu continues avec « {strategyName} » ({projMonthlyEur} €/mois) — Estimation réaliste :
                        </span>
                        <span className="text-[10px] text-slate-400">
                          Fourchette basse (marché difficile) → Moyenne réaliste → Fourchette haute (tendance 17 ans)
                        </span>
                      </div>
                      <div className="mt-2 overflow-x-auto">
                        <table className="w-full text-left text-xs">
                          <thead className="border-b border-slate-800 text-slate-400">
                            <tr>
                              <th className="py-2">Échéance</th>
                              <th className="py-2 text-right">Versé de ta poche</th>
                              <th className="py-2 text-right">Marché difficile (Bas)</th>
                              <th className="py-2 text-right">Pronostic Moyen</th>
                              <th className="py-2 text-right">Tendance 17 ans (Haut)</th>
                              <th className="py-2 text-right">Proba d&apos;être en gain</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/60">
                            {horizons.map((h) => {
                              const pocket = Math.round(totalPeaEur + projMonthlyEur * 12 * h.yrs);
                              const lowVal = simPath(h.yrs <= 2 ? rateSet.low : rateSet.lowLong, h.yrs);
                              const midVal = simPath(rateSet.central, h.yrs);
                              const highVal = simPath(rateSet.high, h.yrs);
                              const midGain = midVal - pocket;
                              return (
                                <tr key={h.yrs} className={h.yrs === 3 ? "bg-emerald-950/15" : ""}>
                                  <td className="py-2 font-medium text-white">{h.label}</td>
                                  <td className="py-2 text-right font-mono text-slate-400">{fmtNumEur(pocket)}</td>
                                  <td className="py-2 text-right font-mono text-amber-300">{fmtNumEur(lowVal)}</td>
                                  <td className="py-2 text-right font-mono font-bold text-emerald-300">
                                    {fmtNumEur(midVal)}{" "}
                                    <span className="text-[10px] font-normal text-emerald-400">
                                      ({midGain >= 0 ? "+" : ""}
                                      {fmtNumEur(midGain)})
                                    </span>
                                  </td>
                                  <td className="py-2 text-right font-mono text-purple-300">{fmtNumEur(highVal)}</td>
                                  <td className="py-2 text-right font-mono font-semibold text-sky-300">~{h.prob} %</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                      <p className="mt-2 text-[10px] text-slate-500">
                        *Transparence 20/20 : sur 1 à 2 ans, la colonne « Marché difficile » peut être inférieure à
                        l&apos;argent versé (c&apos;est normal en bourse). À partir de 3–5 ans, les intérêts composés et
                        tes versements réguliers prennent le dessus.
                      </p>
                    </div>
                  </div>
                );
              })()}

              {/* THERMOMÈTRE PSYCHOLOGIQUE : QUAND FAUT-IL VRAIMENT S'INQUIÉTER ? */}
              <div className="mt-5 rounded-xl border border-amber-500/30 bg-amber-950/15 p-4">
                <h4 className="text-xs font-bold uppercase tracking-wide text-amber-300">
                  Guide Anti-Panique — À partir de combien de temps dois-tu vraiment t&apos;inquiéter si ça baisse ?
                </h4>
                <div className="mt-3 grid grid-cols-1 gap-3 text-xs md:grid-cols-3">
                  <div className="rounded-lg border border-emerald-500/30 bg-slate-950/70 p-3">
                    <div className="font-bold text-emerald-300">
                      1 à 12 mois : -{normalDipA} € sur {projMonthlyEur} € (-10 %)
                    </div>
                    <p className="mt-1 leading-relaxed text-slate-300">
                      <strong>NE T&apos;INQUIÈTE PAS.</strong> Perdre temporairement 30 € sur 300 € en 1 an arrive
                      presque 1 année sur 2 en bourse. Tant que tu ne vends pas, ce n&apos;est pas une perte — et tes
                      prochains achats paient moins cher !
                    </p>
                  </div>
                  <div className="rounded-lg border border-amber-500/30 bg-slate-950/70 p-3">
                    <div className="font-bold text-amber-300">1 à 2 ans : -15 % à -25 % (Bear Market)</div>
                    <p className="mt-1 leading-relaxed text-slate-300">
                      <strong>DÉSAGRÉABLE MAIS NORMAL</strong> (ex. 2022 ou 2008). Un cycle baissier dure souvent 12 à
                      24 mois avant de repartir. C&apos;est précisément pendant ces mois rouges que tu fabriques tes
                      plus gros gains des 5 années suivantes.
                    </p>
                  </div>
                  <div className="rounded-lg border border-red-500/30 bg-slate-950/70 p-3">
                    <div className="font-bold text-red-300">Quand s&apos;inquiéter VRAIMENT ?</div>
                    <p className="mt-1 leading-relaxed text-slate-300">
                      Uniquement si tu as besoin de cet argent avant 5 ans (d&apos;où tes 40 k€ d&apos;apport protégés
                      hors PEA !) ou si tu fais du levier (Choix B) alors que les secousses t&apos;empêchent de dormir →
                      dans ce cas, repasse sereinement sur le <strong>Choix A</strong>.
                    </p>
                  </div>
                </div>
              </div>
            </div>

            {/* 4. DANS COMBIEN DE TEMPS ÇA VA ÊTRE VRAIMENT RENTABLE ? */}
            <div className="rounded-2xl border border-emerald-500/30 bg-slate-900/80 p-6">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <h3 className="text-base font-bold text-white">
                    Question 4 — Dans combien de temps mon PEA devient vraiment rentable ?
                  </h3>
                  <p className="mt-1 text-xs text-slate-300">
                    En bourse, <strong>1 an est trop court</strong> (ça monte et ça descend). La vraie rentabilité vient
                    des <strong>intérêts composés sur 5 à 10+ ans</strong> — et ton PEA passe à fiscalité réduite le{" "}
                    <strong className="text-emerald-300">10/06/2029</strong> !
                  </p>
                </div>
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/30 px-3.5 py-2 text-right">
                  <div className="text-[11px] text-emerald-300">Proba historique de gain sur {projHorizonYears} an(s)</div>
                  <div className="text-xl font-bold text-white">~{winProbPct} %</div>
                </div>
              </div>

              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-300">Versement mensuel simulé</span>
                    <strong className="text-white">{projMonthlyEur} € / mois</strong>
                  </div>
                  <input
                    type="range"
                    min={100}
                    max={1000}
                    step={50}
                    value={projMonthlyEur}
                    onChange={(e) => setProjMonthlyEur(Number(e.target.value))}
                    className="mt-2 w-full accent-emerald-500"
                  />
                </div>
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
                  <div className="flex justify-between text-xs">
                    <span className="text-slate-300">Durée d&apos;investissement</span>
                    <strong className="text-white">{projHorizonYears} ans</strong>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={15}
                    step={1}
                    value={projHorizonYears}
                    onChange={(e) => setProjHorizonYears(Number(e.target.value))}
                    className="mt-2 w-full accent-blue-500"
                  />
                </div>
              </div>

              <div className="mt-4">
                <HorizonProjectionChart
                  initialCapitalEur={totalPeaEur}
                  monthlyDepositEur={projMonthlyEur}
                  horizonYears={projHorizonYears}
                />
              </div>

              <div className="mt-4 grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
                  <div className="text-slate-400">Argent versé de ta poche</div>
                  <div className="mt-1 text-lg font-bold text-slate-200">{fmtNumEur(totalPocket)}</div>
                </div>
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-3.5">
                  <div className="text-emerald-300">Capital estimé (scénario central +8 %/an)</div>
                  <div className="mt-1 text-lg font-bold text-white">{fmtNumEur(centralEst)}</div>
                </div>
                <div className="rounded-xl border border-purple-500/30 bg-purple-950/20 p-3.5">
                  <div className="text-purple-300">Gains créés par le marché (intérêts composés)</div>
                  <div className="mt-1 text-lg font-bold text-emerald-400">+{fmtNumEur(centralGain)}</div>
                </div>
              </div>
              <p className="mt-2.5 text-[11px] text-slate-500">
                Simulation pédagogique basée sur les moyennes historiques long terme (MSCI World). En bourse, aucun
                rendement futur n&apos;est garanti — les courbes Prudent (+4 %) et Optimiste (+11 %) montrent l&apos;incertitude réelle.
              </p>
            </div>

            {/* 4. PRONOSTIC COURT TERME LISIBLE (CÔNE PROBABILISTE 20 JOURS) */}
            {activeFan && (
              <div className="rounded-2xl border border-purple-500/30 bg-slate-900/80 p-6">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-base font-bold text-white">
                      Question 5 — Où peut aller le prix de WPEA dans les 20 prochains jours ?
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-400">
                      C&apos;est la « météo des prix possibles » (pas une boule de cristal) :{" "}
                      <span className="text-red-300">Rouge = zone soldes</span> •{" "}
                      <span className="text-white">Blanc = scénario central</span> •{" "}
                      <span className="text-purple-300">Violet = forte hausse</span>.
                    </p>
                  </div>
                  <span className="rounded-lg bg-slate-800 px-3 py-1 text-xs font-bold text-white">
                    WPEA actuel : {activeFan.currentPrice} €
                  </span>
                </div>
                <div className="mt-4">
                  <ProbabilisticFanChart
                    data={activeFan.fanChart}
                    targetLimitPrice={activeFan.limitAnalysis.targetLimitPrice}
                    ticker={activeFan.ticker}
                  />
                </div>
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-2.5 text-xs text-slate-300">
                  <span>{activeFan.headline}</span>
                  <button
                    onClick={() => setViewMode("expert")}
                    className="font-semibold text-blue-400 hover:text-blue-300"
                  >
                    Ouvrir le Mode Expert (6 onglets, Phase 0, Auto-Audit, Actus) →
                  </button>
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* MODE EXPERT — 6 onglets complets */}
      {viewMode === "expert" && (
        <>
          {/* Unified Single-Source-of-Truth Verdict Bar (prevents cross-tab confusion) */}
      {state.radar && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/90 px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">
              Verdict Officiel Unique :
            </span>
            <span
              className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                state.radar.dailyBanner.tone === "GREEN"
                  ? "bg-emerald-500/20 text-emerald-300"
                  : state.radar.dailyBanner.tone === "AMBER"
                    ? "bg-amber-500/20 text-amber-300"
                    : "bg-red-500/20 text-red-300"
              }`}
            >
              {state.radar.dailyBanner.actionBadge}
            </span>
            <span className="text-slate-300">
              (Seul le Protocole Mécanique décide)
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="text-slate-400">
              Simulateur Shadow IA :{" "}
              <strong className="text-indigo-300">{shadowLabelFr}</strong>
              <span className="text-slate-500"> (informatif, ne bloque jamais ton achat)</span>
            </span>
            {!isCommitteeFreshToday && (
              <span className="rounded bg-amber-500/15 px-2 py-0.5 font-semibold text-amber-300">
                Rapport Codex {committeeDateIso ? `du ${committeeDateIso}` : "non lancé"} → clique « Lancer Comité Codex »
              </span>
            )}
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <nav className="mb-4 flex flex-wrap gap-2">
        {tabs.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-semibold transition ${
              tab === t.id
                ? "bg-blue-600 text-white shadow-lg shadow-blue-600/20"
                : "border border-slate-800 bg-slate-900/70 text-slate-300 hover:bg-slate-800"
            }`}
          >
            {t.icon}
            {t.label}
          </button>
        ))}
      </nav>

      {/* Beginner AI Guide Banner for EVERY active tab */}
      <div className="mb-6 rounded-xl border border-sky-500/30 bg-sky-950/20 px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-sky-300">
            <Bot className="h-4 w-4 text-sky-400" />
            Guide Débutant IA — {fallbackPageGuides[tab].title}
          </div>
          <span
            className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
              aiPageGuideText
                ? "bg-indigo-500/20 text-indigo-300"
                : "bg-slate-800 text-slate-300"
            }`}
          >
            {aiPageGuideText
              ? `Sur mesure Codex IA (${todayIso})`
              : "Guide temps réel (clique « Lancer Comité Codex » pour l'enrichir avec les actus du jour)"}
          </span>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-slate-200">
          {aiPageGuideText ?? fallbackPageGuides[tab].body}
        </p>
      </div>

      {/* TAB 1: COCKPIT & CHECKBOXES */}
      {tab === "cockpit" && (
        <div className="space-y-6">
          {/* V6.4 Deterministic 1-Sentence Daily Decision Banner + Composite Tension Index */}
          {state.radar && (
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
              <div
                className={`rounded-xl border p-4 lg:col-span-2 ${
                  state.radar.dailyBanner.tone === "GREEN"
                    ? "border-emerald-500/40 bg-emerald-950/20"
                    : state.radar.dailyBanner.tone === "AMBER"
                      ? "border-amber-500/40 bg-amber-950/20"
                      : "border-red-500/40 bg-red-950/20"
                }`}
              >
                <div className="flex items-center gap-2">
                  <span
                    className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ${
                      state.radar.dailyBanner.tone === "GREEN"
                        ? "bg-emerald-500/20 text-emerald-300"
                        : state.radar.dailyBanner.tone === "AMBER"
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-red-500/20 text-red-300"
                    }`}
                  >
                    {state.radar.dailyBanner.actionBadge}
                  </span>
                  <span className="text-[11px] text-slate-400">Décision du jour (règles déterministes V6.4)</span>
                </div>
                <p className="mt-2 text-sm font-semibold text-white">{state.radar.dailyBanner.oneSentence}</p>
                <p className="mt-1 text-xs text-slate-400">{state.radar.dailyBanner.subNote}</p>

                <div className="mt-3 grid grid-cols-1 gap-3 border-t border-slate-800/70 pt-3 sm:grid-cols-2">
                  {(() => {
                    const aiBrief = isCommitteeFreshToday
                      ? state.latestCommittee?.parsedOutput?.beginner_daily_briefing
                      : undefined;
                    const leftTitle = aiBrief?.why_not_today_title ?? state.radar!.dailyBanner.whyNotTodayTitle;
                    const leftPoints = aiBrief?.why_not_today_points ?? state.radar!.dailyBanner.whyNotTodayReasons;
                    const rightTitle = aiBrief?.why_target_day_title ?? state.radar!.dailyBanner.whyTargetDayTitle;
                    const rightPoints = aiBrief?.why_target_day_points ?? state.radar!.dailyBanner.whyTargetDayReasons;
                    return (
                      <>
                        {!isCommitteeFreshToday && committeeDateIso && (
                          <div className="rounded-lg border border-amber-500/30 bg-amber-950/20 px-3 py-2 text-[11px] text-amber-200 sm:col-span-2">
                            Le dernier rapport Codex date du <strong>{committeeDateIso}</strong> : pour éviter toute
                            contradiction avec la séance d&apos;aujourd&apos;hui ({todayIso}), les explications
                            ci-dessous affichent le moteur temps réel. Clique sur « Lancer Comité Codex » en haut pour
                            générer la version IA sur mesure du jour.
                          </div>
                        )}
                        <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 p-3">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[11px] font-bold text-amber-300">{leftTitle}</span>
                            {aiBrief && (
                              <span className="rounded bg-indigo-500/20 px-1.5 py-0.5 text-[9px] font-semibold text-indigo-300">
                                Sur mesure Codex IA
                              </span>
                            )}
                          </div>
                          <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-[11px] leading-relaxed text-slate-300">
                            {leftPoints.map((r, i) => (
                              <li key={i}>{r}</li>
                            ))}
                          </ul>
                        </div>
                        <div className="rounded-lg border border-slate-800/80 bg-slate-950/60 p-3">
                          <div className="text-[11px] font-bold text-emerald-300">{rightTitle}</div>
                          <ul className="mt-1.5 list-disc space-y-1.5 pl-4 text-[11px] leading-relaxed text-slate-300">
                            {rightPoints.map((r, i) => (
                              <li key={i}>{r}</li>
                            ))}
                          </ul>
                        </div>
                        {aiBrief?.market_lesson_of_the_day && (
                          <div className="rounded-lg border border-sky-500/30 bg-sky-950/20 p-3 sm:col-span-2">
                            <div className="text-[11px] font-bold text-sky-300">
                              La leçon bourse du jour (expliquée simplement par l&apos;IA)
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-slate-200">
                              {aiBrief.market_lesson_of_the_day}
                            </p>
                          </div>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-slate-300">Indice Composite de Tension</span>
                  <span className="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-bold text-amber-300">
                    {state.radar.tensionIndex.label}
                  </span>
                </div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-2xl font-bold text-white">
                    {state.radar.tensionIndex.score0To100 !== null ? state.radar.tensionIndex.score0To100 : "—"}
                  </span>
                  <span className="text-xs text-slate-400">/ 100 (Shadow)</span>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full ${
                      (state.radar.tensionIndex.score0To100 ?? 0) >= 70
                        ? "bg-red-500"
                        : (state.radar.tensionIndex.score0To100 ?? 0) >= 45
                          ? "bg-amber-500"
                          : "bg-emerald-500"
                    }`}
                    style={{ width: `${state.radar.tensionIndex.score0To100 ?? 0}%` }}
                  />
                </div>
                <p className="mt-2 text-[10px] text-slate-500">{state.radar.tensionIndex.disclaimer}</p>
              </div>
            </div>
          )}

          {/* Top KPI Row */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div className="text-xs text-slate-400">Valeur Comptable PEA</div>
              <div className="mt-1 text-2xl font-bold text-white">{fmtEur(totalPeaMicro)}</div>
              <div className="mt-1 text-xs text-slate-400">
                Apports cumulés : {fmtEur(state.projection.totalDepositsMicro)}
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div className="text-xs text-slate-400">Régime SMA 200</div>
              <div
                className={`mt-1 text-2xl font-bold ${
                  state.market.regime.regime === "GREEN" ? "text-emerald-400" : "text-amber-400"
                }`}
              >
                {state.market.regime.regime === "GREEN" ? "VERT (GO)" : "ROUGE (WAIT)"}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                Ratio P/SMA200 : {state.market.regime.ratio ? state.market.regime.ratio.toFixed(4) : "Sync requise"}
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div className="text-xs text-slate-400">Palier Lifecycle Irréversible</div>
              <div className="mt-1 text-2xl font-bold text-blue-400">
                Palier {state.tierConfig.tier} ({state.tierConfig.grossExposureGreen.toFixed(2)}x)
              </div>
              <div className="mt-1 text-xs text-slate-400">
                Cible VERT : {Math.round(state.tierConfig.wpeaWeight * 100)} % WPEA /{" "}
                {Math.round(state.tierConfig.cl2Weight * 100)} % CL2
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-4">
              <div className="text-xs text-slate-400">Gate Phase 0 (Verrou CL2)</div>
              <div className="mt-1 flex items-center gap-2 text-lg font-bold">
                {phase0Passed ? (
                  <span className="flex items-center gap-1.5 text-emerald-400">
                    <ShieldCheck className="h-5 w-5" /> FRANCHI
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5 text-amber-400">
                    <ShieldAlert className="h-5 w-5" /> VERROUILLÉ
                  </span>
                )}
              </div>
              <div className="mt-1 text-xs text-slate-400">
                {phase0Passed ? "CL2 autorisé selon protocole" : "0 % CL2 tant que Phase 0 non validée"}
              </div>
            </div>
          </div>

          {/* Live Market Weather & Codex Committee Summary */}
          <div className="rounded-xl border border-indigo-500/30 bg-slate-900/80 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-indigo-300">
                <Bot className="h-4 w-4" />
                Météo Marché & Synthèse Comité Codex (Informatif / Shadow)
              </div>
              {state.latestCommittee?.parsedOutput && (
                <span className="rounded-full border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-bold text-indigo-200">
                  Simulateur Shadow IA : {shadowLabelFr} (ne bloque pas le feu officiel)
                </span>
              )}
            </div>
            <div className="mt-3 grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-5">
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <div className="text-[11px] text-slate-400">CNN Fear & Greed</div>
                <div className={`mt-0.5 font-bold ${cnnFng !== undefined && cnnFng <= 25 ? "text-red-400" : "text-white"}`}>
                  {cnnFng !== undefined ? `${cnnFng} / 100` : "—"}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <div className="text-[11px] text-slate-400">VIX / VIX3M</div>
                <div className={`mt-0.5 font-bold ${vixRatio && vixRatio > 1 ? "text-amber-400" : "text-emerald-400"}`}>
                  {vixRatio ? `${vixRatio.toFixed(3)} ${vixRatio > 1 ? "(Stress)" : "(Calme)"}` : "—"}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <div className="text-[11px] text-slate-400">Volatilité RV20</div>
                <div
                  className={`mt-0.5 font-bold ${
                    state.market.regime.rv20Triggered ? "text-amber-400" : "text-emerald-400"
                  }`}
                >
                  {state.market.regime.rv20Annualized
                    ? `${(state.market.regime.rv20Annualized * 100).toFixed(1)} %`
                    : "—"}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <div className="text-[11px] text-slate-400">US 10Y / HY Spread</div>
                <div className="mt-0.5 font-bold text-white">
                  {us10y !== undefined ? `${us10y.toFixed(2)}%` : "—"} /{" "}
                  {hySpread !== undefined ? `${hySpread.toFixed(2)}%` : "—"}
                </div>
              </div>
              <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                <div className="text-[11px] text-slate-400">Crypto F&G</div>
                <div className="mt-0.5 font-bold text-white">
                  {cryptoFng !== undefined ? `${cryptoFng} / 100` : "—"}
                </div>
              </div>
            </div>
            {state.latestCommittee?.parsedOutput && (
              <p className="mt-3 text-xs text-slate-300">
                <strong className="text-slate-100">Avis Codex :</strong>{" "}
                {state.latestCommittee.parsedOutput.advisory_summary}
              </p>
            )}
          </div>

          {/* Logical Next Appointments Card */}
          {state.schedule && (
            <div className="rounded-xl border border-emerald-500/30 bg-slate-900/80 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-emerald-300">
                  Calendrier d&apos;Action Logique (Dates calculées sur séances pleines Paris + New York)
                </div>
                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-semibold ${
                    state.schedule.isTodayFullCommonSession
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-amber-500/15 text-amber-300"
                  }`}
                >
                  {state.schedule.todayStatus}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-3">
                {[state.schedule.nextSync, state.schedule.nextBuyWindow, state.schedule.nextMilestone].map((item) => (
                  <div key={item.badge} className="rounded-lg border border-slate-800 bg-slate-950/70 p-3">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-bold uppercase tracking-wide text-blue-300">{item.title}</span>
                      <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                        {item.badge}
                      </span>
                    </div>
                    <div className="mt-1.5 text-sm font-bold capitalize text-white">{item.dateLabel}</div>
                    <div className="text-[11px] font-medium text-emerald-400">{item.timeWindow}</div>
                    <p className="mt-1.5 text-[11px] leading-relaxed text-slate-400">{item.reason}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Monthly Variable Deposit C_m Calculator */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
            <h2 className="text-base font-semibold text-white">
              1. Saisis ton versement PEA de ce mois-ci (C_m variable)
            </h2>
            <p className="mt-1 text-xs text-slate-400">
              L&apos;optimiseur lexicographique respecte les parts indivisibles et le seuil BoursoBank (200 € ETF PEA).
            </p>
            <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
              <div>
                <label className="block text-xs font-medium text-slate-300">Montant versé ce mois (€)</label>
                <input
                  type="number"
                  min={0}
                  step="10"
                  value={depositInput}
                  onChange={(e) => setDepositInput(e.target.value)}
                  className="mt-1 w-44 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-blue-500 focus:outline-none"
                />
              </div>
              <label className="flex items-center gap-2 pb-2 text-xs text-slate-300">
                <input
                  type="checkbox"
                  checked={isBoursoMarketsFree}
                  onChange={(e) => setIsBoursoMarketsFree(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-600 bg-slate-900"
                />
                WPEA éligible 0 € achat BoursoMarkets sur mon compte
              </label>
              <button
                onClick={handleComputePlan}
                disabled={busyAction !== null}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busyAction === "plan" ? "Calcul..." : "Calculer le plan & générer la checklist"}
              </button>
            </div>
          </div>

          {/* Interactive Order Validation Checklist */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-5">
            <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
              <div>
                <h2 className="text-base font-semibold text-white">
                  2. Checklist d&apos;ordres à cocher & valider en base SQLite
                </h2>
                <p className="text-xs text-slate-400">
                  Coche chaque ordre passé sur BoursoBank, ajuste si besoin le prix/qté/frais réel, puis valide.
                </p>
              </div>
              <button
                onClick={handleValidateCheckedOrders}
                disabled={busyAction !== null || openOrders.length === 0}
                className="inline-flex items-center gap-2 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-40"
              >
                <CheckCircle2 className="h-4 w-4" />
                {busyAction === "validate" ? "Enregistrement..." : "Valider les lignes cochées en base"}
              </button>
            </div>

            {openOrders.length === 0 ? (
              <div className="mt-4 rounded-lg border border-dashed border-slate-800 p-6 text-center text-sm text-slate-400">
                Aucun ordre en attente. Saisis ton versement mensuel ci-dessus pour générer tes instructions.
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                {openOrders.map((ord) => {
                  const edit = orderEdits[ord.id];
                  const isChecked = Boolean(checkedOrders[ord.id]);
                  const remaining = ord.proposed_qty - ord.filled_qty;
                  return (
                    <div
                      key={ord.id}
                      className={`rounded-xl border p-4 transition ${
                        isChecked
                          ? "border-blue-500/70 bg-blue-950/20"
                          : "border-slate-800 bg-slate-950/60"
                      }`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <label className="flex cursor-pointer items-start gap-3">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={(e) =>
                              setCheckedOrders((prev) => ({ ...prev, [ord.id]: e.target.checked }))
                            }
                            className="mt-1 h-5 w-5 rounded border-slate-600 bg-slate-900 accent-blue-500"
                          />
                          <div>
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded px-2 py-0.5 text-xs font-bold ${
                                  ord.action === "BUY"
                                    ? "bg-emerald-500/20 text-emerald-300"
                                    : "bg-red-500/20 text-red-300"
                                }`}
                              >
                                {ord.action === "BUY" ? "ACHAT" : "VENTE"}
                              </span>
                              <span className="font-bold text-white">
                                {remaining} × {ord.ticker}
                              </span>
                              <span className="text-xs text-slate-400">({ord.isin})</span>
                              <span className="rounded bg-slate-800 px-2 py-0.5 text-xs text-slate-300">
                                Poche {ord.pocket}
                              </span>
                              <span className="rounded bg-amber-500/15 px-2 py-0.5 text-xs text-amber-300">
                                {ord.status} ({ord.filled_qty}/{ord.proposed_qty})
                              </span>
                            </div>
                            <p className="mt-1 text-xs text-slate-300">{ord.rationale}</p>
                            <p className="mt-0.5 text-[11px] text-slate-500">
                              Créneau : {ord.execution_window} • Limite conseillée :{" "}
                              {(ord.limit_price_micro / 1e6).toFixed(3)} €
                            </p>
                          </div>
                        </label>

                        <button
                          onClick={() => handleSkipOrder(ord.id)}
                          className="rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-400 hover:border-red-500/50 hover:text-red-300"
                        >
                          Ignorer / Reporter
                        </button>
                      </div>

                      {edit && (
                        <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-800/80 pt-3 sm:grid-cols-6">
                          <div>
                            <label className="text-[11px] text-slate-400">Qté réelle</label>
                            <input
                              type="number"
                              min={1}
                              max={remaining}
                              value={edit.qty}
                              onChange={(e) =>
                                setOrderEdits((p) => ({ ...p, [ord.id]: { ...p[ord.id], qty: e.target.value } }))
                              }
                              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400">Prix unitaire (€)</label>
                            <input
                              type="text"
                              value={edit.priceEur}
                              onChange={(e) =>
                                setOrderEdits((p) => ({
                                  ...p,
                                  [ord.id]: { ...p[ord.id], priceEur: e.target.value },
                                }))
                              }
                              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400">Frais réels (€)</label>
                            <input
                              type="text"
                              value={edit.feeEur}
                              onChange={(e) =>
                                setOrderEdits((p) => ({
                                  ...p,
                                  [ord.id]: { ...p[ord.id], feeEur: e.target.value },
                                }))
                              }
                              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400">Date transaction</label>
                            <input
                              type="date"
                              value={edit.tradeDate}
                              onChange={(e) =>
                                setOrderEdits((p) => ({
                                  ...p,
                                  [ord.id]: { ...p[ord.id], tradeDate: e.target.value, settlementDate: e.target.value },
                                }))
                              }
                              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400">Émotion</label>
                            <select
                              value={edit.emotionalTag}
                              onChange={(e) =>
                                setOrderEdits((p) => ({
                                  ...p,
                                  [ord.id]: {
                                    ...p[ord.id],
                                    emotionalTag: e.target.value as "CALME" | "PEUR" | "FOMO" | "IMPULSION",
                                  },
                                }))
                              }
                              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                            >
                              <option value="CALME">CALME</option>
                              <option value="PEUR">PEUR</option>
                              <option value="FOMO">FOMO</option>
                              <option value="IMPULSION">IMPULSION</option>
                            </select>
                          </div>
                          <div>
                            <label className="text-[11px] text-slate-400">Note</label>
                            <input
                              type="text"
                              placeholder="Optionnel..."
                              value={edit.note}
                              onChange={(e) =>
                                setOrderEdits((p) => ({ ...p, [ord.id]: { ...p[ord.id], note: e.target.value } }))
                              }
                              className="mt-0.5 w-full rounded border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-white"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Current Positions Snapshot */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h3 className="text-sm font-semibold text-white">Positions actuelles dans le Sous-Grand-Livre PEA</h3>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-2">Compte</th>
                    <th className="py-2">Ticker / ISIN</th>
                    <th className="py-2">Poche</th>
                    <th className="py-2 text-right">Parts</th>
                    <th className="py-2 text-right">Valeur comptable</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {state.projection.positions.map((pos) => (
                    <tr key={pos.accountCode}>
                      <td className="py-2 font-mono text-slate-300">{pos.accountCode}</td>
                      <td className="py-2 font-medium text-white">
                        {pos.ticker} <span className="text-slate-500">({pos.isin})</span>
                      </td>
                      <td className="py-2">
                        <span className="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300">
                          {pos.pocket}
                        </span>
                      </td>
                      <td className="py-2 text-right font-mono">{pos.qty}</td>
                      <td className="py-2 text-right font-semibold text-white">{fmtEur(pos.bookValueMicro)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 border-t border-slate-800 pt-3 text-xs sm:grid-cols-4">
              <div>
                <span className="text-slate-400">Espèces Core :</span>{" "}
                <strong className="text-white">{fmtEur(state.projection.cashCoreSettledMicro)}</strong>
              </div>
              <div>
                <span className="text-slate-400">Espèces Tactique :</span>{" "}
                <strong className="text-white">{fmtEur(state.projection.cashTacticalSettledMicro)}</strong>
              </div>
              <div>
                <span className="text-slate-400">Espèces Réservées :</span>{" "}
                <strong className="text-white">{fmtEur(state.projection.cashReservedMicro)}</strong>
              </div>
              <div>
                <span className="text-slate-400">Frais courtage cumulés :</span>{" "}
                <strong className="text-amber-300">{fmtEur(state.projection.totalFeesMicro)}</strong>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: LEDGER & HISTORY */}
      {tab === "ledger" && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h2 className="text-base font-semibold text-white">Historique des Exécutions Validées (Checkboxes)</h2>
            {state.recentExecutions.length === 0 ? (
              <p className="mt-3 text-xs text-slate-400">Aucune exécution validée pour l&apos;instant.</p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-slate-400">
                    <tr>
                      <th className="py-2">Date</th>
                      <th className="py-2">Ordre</th>
                      <th className="py-2 text-right">Qté</th>
                      <th className="py-2 text-right">Prix réel</th>
                      <th className="py-2 text-right">Frais</th>
                      <th className="py-2">Adhérence</th>
                      <th className="py-2">Émotion</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {state.recentExecutions.map((ex) => (
                      <tr key={ex.id}>
                        <td className="py-2 text-slate-300">{ex.trade_date}</td>
                        <td className="py-2 font-medium text-white">
                          {ex.action} {ex.ticker} ({ex.pocket})
                        </td>
                        <td className="py-2 text-right font-mono">{ex.actual_qty}</td>
                        <td className="py-2 text-right">{(ex.actual_unit_price_micro / 1e6).toFixed(3)} €</td>
                        <td className="py-2 text-right">{fmtEur(ex.actual_fee_micro)}</td>
                        <td className="py-2">
                          <span
                            className={`rounded px-2 py-0.5 text-[11px] ${
                              ex.adherence_status === "CONFORME"
                                ? "bg-emerald-500/15 text-emerald-300"
                                : "bg-amber-500/15 text-amber-300"
                            }`}
                          >
                            {ex.adherence_status}
                          </span>
                        </td>
                        <td className="py-2 text-slate-300">{ex.emotional_tag}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">Journal Comptable Append-Only (Partie Double)</h2>
              <span className="font-mono text-xs text-emerald-400">
                Débits = {fmtEur(state.projection.totalDebitsMicro)} | Crédits ={" "}
                {fmtEur(state.projection.totalCreditsMicro)}
              </span>
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-800 text-slate-400">
                  <tr>
                    <th className="py-2">#</th>
                    <th className="py-2">Date</th>
                    <th className="py-2">Type</th>
                    <th className="py-2">Description</th>
                    <th className="py-2 text-right">Volume équilibré</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {state.ledgerEntries.map((le) => (
                    <tr key={le.id}>
                      <td className="py-2 font-mono text-slate-500">{le.id}</td>
                      <td className="py-2 text-slate-300">{le.trade_date}</td>
                      <td className="py-2 font-mono text-blue-300">{le.entry_type}</td>
                      <td className="py-2 text-slate-200">{le.description}</td>
                      <td className="py-2 text-right font-semibold text-white">{fmtEur(le.total_micro)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {state.circuitBreakers.length > 0 && (
            <div className="rounded-xl border border-red-500/40 bg-red-950/20 p-5">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-red-300">
                <AlertTriangle className="h-4 w-4" /> Événements Circuit Breaker
              </h3>
              <ul className="mt-2 space-y-2 text-xs text-red-200">
                {state.circuitBreakers.map((cb) => (
                  <li key={cb.id}>
                    [{cb.triggered_at.slice(0, 10)}] <strong>{cb.trigger_type}</strong> — {cb.description}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {/* TAB 3: CHARTS & SIGNALS */}
      {tab === "charts" && (
        <div className="space-y-6">
          {/* V6.3 Probabilistic Future Cone & Intra-Month Timing */}
          {state.intraMonth && (state.intraMonth.wpea || state.intraMonth.cl2) && (() => {
            const active = fanAsset === "wpea" ? state.intraMonth!.wpea : state.intraMonth!.cl2;
            if (!active) return null;
            return (
              <div className="rounded-xl border border-purple-500/30 bg-slate-900/80 p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-base font-semibold text-white">
                      Cône Probabiliste Futur (20 séances) & Timing Intra-Mois — V6.3
                    </h2>
                    <p className="text-xs text-slate-400">
                      Bootstrap par blocs EWMA (500 trajectoires) — scénarios de volatilité, jamais une boule de cristal.
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() => setFanAsset("wpea")}
                      className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                        fanAsset === "wpea" ? "bg-blue-600 text-white" : "border border-slate-700 bg-slate-950 text-slate-300"
                      }`}
                    >
                      WPEA (x1)
                    </button>
                    <button
                      onClick={() => setFanAsset("cl2")}
                      className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${
                        fanAsset === "cl2" ? "bg-purple-600 text-white" : "border border-slate-700 bg-slate-950 text-slate-300"
                      }`}
                    >
                      CL2 (x2)
                    </button>
                  </div>
                </div>

                <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/70 p-3 text-xs">
                  <div className="font-bold text-emerald-300">{active.headline}</div>
                  <p className="mt-1 text-slate-300">{active.explanation}</p>
                </div>

                <div className="mt-4">
                  <ProbabilisticFanChart
                    data={active.fanChart}
                    targetLimitPrice={active.limitAnalysis.targetLimitPrice}
                    ticker={active.ticker}
                  />
                </div>

                <div className="mt-4 grid grid-cols-2 gap-3 text-xs sm:grid-cols-5">
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Prix / Solde 1 an</div>
                    <div className="mt-0.5 font-bold text-white">
                      {active.currentPrice} € ({(active.drawdownFrom52wHighPct * 100).toFixed(1)} %)
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Proba limite touchée</div>
                    <div className="mt-0.5 font-bold text-emerald-300">
                      {(active.limitAnalysis.hitProbability * 100).toFixed(0)} % (≤ {active.deadlineIso})
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Gain si touchée</div>
                    <div className="mt-0.5 font-bold text-emerald-400">
                      +{(active.limitAnalysis.avgGainIfHitPct * 100).toFixed(2)} %
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Surcoût si ratée (Deadline)</div>
                    <div className="mt-0.5 font-bold text-red-300">
                      +{(active.limitAnalysis.avgExtraCostIfMissedPct * 100).toFixed(2)} %
                    </div>
                  </div>
                  <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="text-[11px] text-slate-400">Gain net espéré vs Jour 1</div>
                    <div
                      className={`mt-0.5 font-bold ${
                        active.limitAnalysis.expectedNetEdgePct >= 0 ? "text-emerald-300" : "text-amber-300"
                      }`}
                    >
                      {(active.limitAnalysis.expectedNetEdgePct * 100).toFixed(2)} %
                    </div>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-950/50 px-3 py-2 text-[11px] text-slate-400">
                  <span>
                    Ablation historique ({active.ablationVsDay1.monthsTested} mois) : Jour 1 ={" "}
                    <strong className="text-white">{fmtNumEur(active.ablationVsDay1.day1FinalEur)}</strong> vs Timing
                    Intra-Mois ={" "}
                    <strong className="text-white">{fmtNumEur(active.ablationVsDay1.timedFinalEur)}</strong> (écart
                    moyen {active.ablationVsDay1.avgBpsEdge} bps, pire regret {active.ablationVsDay1.worstRegretPct} %)
                  </span>
                  <span
                    className={`rounded px-2 py-0.5 font-bold ${
                      active.ablationVsDay1.beatsDay1Net
                        ? "bg-emerald-500/15 text-emerald-300"
                        : "bg-amber-500/15 text-amber-300"
                    }`}
                  >
                    {active.ablationVsDay1.beatsDay1Net ? "BAT JOUR 1" : "JOUR 1 RESTE SUPÉRIEUR (SHADOW)"}
                  </span>
                </div>
              </div>
            );
          })()}

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h2 className="mb-1 text-base font-semibold text-white">
              Signal de Régime SMA 200 & Bande de Sortie (-2 %)
            </h2>
            <p className="mb-4 text-xs text-slate-400">
              {state.market.regime.reason} • Volatilité réalisée 20 jours (RV20 Shadow) :{" "}
              <strong className="text-slate-200">{rv20PctText}</strong> (seuil alerte : ≥ 30 % sur 2 jours).
            </p>
            <SignalSmaChart series={state.market.signalSeries} sma200={state.market.regime.sma200} />
          </div>

          {/* V6.4 Smart Money 5 Canaries + PEA Momentum Ranking (Shadow / Informatif) */}
          {state.radar && (
            <>
              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                <h3 className="text-sm font-semibold text-white">Radar Smart Money — Les 5 Canaris Inter-Marchés</h3>
                <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {state.radar.canaries.map((c) => (
                    <div key={c.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-[11px] font-bold text-blue-300">{c.pair}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                            c.status === "SAIN"
                              ? "bg-emerald-500/15 text-emerald-300"
                              : c.status === "TENDU"
                                ? "bg-red-500/15 text-red-300"
                                : "bg-slate-800 text-slate-300"
                          }`}
                        >
                          {c.status}
                        </span>
                      </div>
                      <div className="mt-1 text-xs font-medium text-slate-200">{c.label}</div>
                      <div className="mt-1 text-base font-bold text-white">{c.value ?? "—"}</div>
                      <div className="text-[11px] text-slate-400">
                        20j : {c.change20dPct !== null ? `${c.change20dPct > 0 ? "+" : ""}${c.change20dPct} %` : "—"}
                      </div>
                      <p className="mt-1.5 text-[10px] leading-snug text-slate-500">{c.explanation}</p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-white">
                    Classement Force Relative / Momentum PEA (Informatif / Shadow)
                  </h3>
                  <span className="text-[11px] text-slate-500">
                    Les performances passées et le momentum ne préjugent pas des performances futures (AMF).
                  </span>
                </div>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 text-slate-400">
                      <tr>
                        <th className="py-2">ETF PEA</th>
                        <th className="py-2 text-right">Cours</th>
                        <th className="py-2 text-right">1M</th>
                        <th className="py-2 text-right">3M</th>
                        <th className="py-2 text-right">6M</th>
                        <th className="py-2 text-right">12M</th>
                        <th className="py-2 text-right">Solde 1 an</th>
                        <th className="py-2 text-right">Score Mom.</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {state.radar.momentumRanking.map((r) => (
                        <tr key={r.ticker}>
                          <td className="py-2">
                            <span className="font-mono font-bold text-white">{r.ticker}</span>{" "}
                            <span className="text-slate-400">{r.name}</span>
                          </td>
                          <td className="py-2 text-right font-mono text-slate-200">
                            {r.lastClose !== null ? `${r.lastClose} €` : "—"}
                          </td>
                          {[r.ret1m, r.ret3m, r.ret6m, r.ret12m].map((v, idx) => (
                            <td
                              key={idx}
                              className={`py-2 text-right font-mono ${
                                v === null ? "text-slate-500" : v >= 0 ? "text-emerald-300" : "text-red-300"
                              }`}
                            >
                              {v !== null ? `${v > 0 ? "+" : ""}${v}%` : "—"}
                            </td>
                          ))}
                          <td className="py-2 text-right font-mono text-amber-300">
                            {r.drawdown52w !== null ? `${r.drawdown52w}%` : "—"}
                          </td>
                          <td className="py-2 text-right font-mono font-bold text-blue-300">
                            {r.compositeScore !== null ? `${r.compositeScore > 0 ? "+" : ""}${r.compositeScore}%` : "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}

          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h3 className="text-sm font-semibold text-white">
              Watchlist Complète en Base ({Object.values(state.market.latestPrices).filter(Boolean).length} actifs synchronisés)
            </h3>
            <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6">
              {Object.entries(state.market.latestPrices)
                .filter(([, v]) => v !== null)
                .map(([ticker, info]) => (
                  <div key={ticker} className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="font-mono text-xs font-bold text-blue-300">{ticker}</div>
                    <div className="mt-0.5 text-sm font-semibold text-white">
                      {info!.close.toFixed(2)}
                    </div>
                    <div className="text-[10px] text-slate-500">{info!.date}</div>
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: NEWS & MACRO */}
      {tab === "news" && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
          <div className="space-y-4 lg:col-span-2">
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
              <h2 className="text-base font-semibold text-white">
                Flux Actus Horodaté (Fed, BCE, GDELT, Optionnels)
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Chaque actu est hashée en SHA-256 et traitée comme donnée non fiable (anti-prompt injection).
              </p>
              <div className="mt-4 space-y-3">
                {state.news.length === 0 ? (
                  <p className="text-xs text-slate-400">
                    Aucune actu en base. Clique sur « Synchroniser Marché & Actus ».
                  </p>
                ) : (
                  state.news.map((n) => (
                    <div key={n.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-[11px] font-medium text-slate-400">
                          {n.source} • {n.published_at.slice(0, 16).replace("T", " ")}
                        </span>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-bold ${
                            n.classification === "CHOC_STRUCTUREL"
                              ? "bg-red-500/20 text-red-300"
                              : n.classification === "VOLATILITE"
                                ? "bg-amber-500/20 text-amber-300"
                                : "bg-slate-800 text-slate-400"
                          }`}
                        >
                          {n.classification === "UNCLASSIFIED"
                            ? "À TRIER"
                            : n.classification === "CHOC_STRUCTUREL"
                              ? "CHOC STRUCTUREL"
                              : n.classification === "VOLATILITE"
                                ? "VOLATILITÉ"
                                : n.classification}
                        </span>
                      </div>
                      <a
                        href={n.url}
                        target="_blank"
                        rel="noreferrer"
                        className="mt-1 block text-sm font-medium text-blue-300 hover:underline"
                      >
                        {n.title}
                      </a>
                      {n.summary && <p className="mt-1 text-xs text-slate-400">{n.summary}</p>}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          <div className="space-y-4">
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
              <h3 className="text-sm font-semibold text-white">Calendrier Macro Officiel Archivé</h3>
              <div className="mt-3 space-y-2.5 text-xs">
                {state.macroEvents.map((ev) => (
                  <div key={ev.id} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-amber-300">{ev.event_type}</span>
                      <span className="font-mono text-slate-400">{ev.event_timestamp_utc.slice(0, 10)}</span>
                    </div>
                    <div className="mt-1 text-slate-200">{ev.title}</div>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
              <h3 className="text-sm font-semibold text-white">Séries Macro (BCE €STR & FRED ALFRED)</h3>
              <div className="mt-3 space-y-2 text-xs">
                {state.macroSeries.length === 0 ? (
                  <p className="text-slate-400">Synchronise pour récupérer l&apos;€STR officiel de la BCE.</p>
                ) : (
                  state.macroSeries.map((m, idx) => (
                    <div key={`${m.series_id}-${idx}`} className="flex items-center justify-between border-b border-slate-800/60 py-1.5">
                      <span className="font-mono text-slate-300">{m.series_id}</span>
                      <span className="font-semibold text-white">
                        {m.value} <span className="text-[10px] text-slate-500">({m.obs_date})</span>
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 5: PHASE 0 BACKTEST & SHADOW LAB */}
      {tab === "backtest" && (
        <div className="space-y-6">
          <div className="flex flex-col justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/80 p-5 sm:flex-row sm:items-center">
            <div>
              <h2 className="text-base font-semibold text-white">
                Moteur Gate Phase 0 (6 Backtests Causaux + Grille 27 Variantes + 3 Profils C_m)
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Signal calculé après clôture J → exécution causale J+1 avec frais BoursoBank & spreads. Aucun achat CL2 avant passage du Gate.
              </p>
            </div>
            <button
              onClick={handleRunBacktest}
              disabled={busyAction !== null}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <Activity className="h-4 w-4" />
              {busyAction === "backtest" ? "Calcul Phase 0..." : "Exécuter le Backtest Phase 0"}
            </button>
          </div>

          {/* V6.5 Self-Auditing Forecast Calibration & Normalized Shadow ML Arena */}
          {state.calibration && (
            <div className="space-y-4">
              <div className="rounded-xl border border-indigo-500/30 bg-slate-900/80 p-5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-white">
                      Auto-Audit des Cônes Probabilistes — Walk-Forward Historique vs Prospectif Live (V6.5)
                    </h3>
                    <p className="text-[11px] text-slate-400">
                      Échantillons non chevauchants, scores propres (Pinball Loss &amp; WIS), garde-fou erreur de forme et séparation stricte historique / prospectif live.
                    </p>
                  </div>
                  <span className="rounded-full border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-200">
                    Snapshots Live archivés : {state.calibration.liveProspective.totalSnapshots} (évalués :{" "}
                    {state.calibration.liveProspective.evaluatedCount})
                  </span>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
                  {[state.calibration.walkForward5d, state.calibration.walkForward20d].map((cal) => (
                    <div key={cal.horizonDays} className="rounded-lg border border-slate-800 bg-slate-950/60 p-4 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-blue-300">Horizon J+{cal.horizonDays} (Walk-Forward)</span>
                        <span className="font-mono text-[11px] text-slate-400">
                          N_eff = {cal.effectiveSamples} • volScale = {cal.recommendedVolScale.toFixed(2)}
                        </span>
                      </div>
                      <p className="mt-1.5 text-slate-200">{cal.verdict}</p>
                      <div className="mt-3 grid grid-cols-3 gap-2 text-[11px]">
                        <div className="rounded bg-slate-900 p-2">
                          <div className="text-slate-400">Couv. P10–P90</div>
                          <div className="font-bold text-white">{(cal.coverage80 * 100).toFixed(1)} % (cible 80 %)</div>
                        </div>
                        <div className="rounded bg-slate-900 p-2">
                          <div className="text-slate-400">Pinball Loss</div>
                          <div className="font-bold text-white">{cal.meanPinballLoss.toFixed(3)} %</div>
                        </div>
                        <div className="rounded bg-slate-900 p-2">
                          <div className="text-slate-400">WIS (Netteté)</div>
                          <div className="font-bold text-white">{cal.meanWis.toFixed(3)} %</div>
                        </div>
                      </div>
                      {cal.shapeErrorNote && (
                        <p className="mt-2 text-[11px] text-amber-300">{cal.shapeErrorNote}</p>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              {state.calibration.arenaWorld && (
                <div className="rounded-xl border border-purple-500/30 bg-slate-900/80 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-white">
                        Arène Shadow Normalisée — Mécanique EWMA vs Challenger ML (Logistique L2) vs Codex IA
                      </h3>
                      <p className="text-[11px] text-slate-400">
                        Même événement commun : « {state.calibration.arenaWorld.eventDefinition} » • Purge causale stricte • 100 % Shadow (0 impact sur les ordres réels).
                      </p>
                    </div>
                    <span className="font-mono text-[11px] text-slate-400">
                      N_eff = {state.calibration.arenaWorld.effectiveSamples} fenêtres non chevauchantes
                    </span>
                  </div>

                  <p className="mt-2 rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-xs text-slate-200">
                    {state.calibration.arenaWorld.verdict}
                  </p>

                  <div className="mt-3 overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-slate-800 text-slate-400">
                        <tr>
                          <th className="py-2">Concurrent (Shadow)</th>
                          <th className="py-2 text-right">Proba actuelle (-3 % / 10j)</th>
                          <th className="py-2 text-right">Brier Score (plus bas = meilleur)</th>
                          <th className="py-2 text-right">Brier Skill Score (BSS)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        <tr>
                          <td className="py-2 font-medium text-slate-300">Climatologie Causale (Référence)</td>
                          <td className="py-2 text-right font-mono">
                            {(state.calibration.arenaWorld.latestProbClimatology * 100).toFixed(1)} %
                          </td>
                          <td className="py-2 text-right font-mono">
                            {state.calibration.arenaWorld.brierClimatology.toFixed(4)}
                          </td>
                          <td className="py-2 text-right font-mono text-slate-400">0,0 %</td>
                        </tr>
                        <tr>
                          <td className="py-2 font-medium text-emerald-300">Moteur Mécanique V6.4 (EWMA)</td>
                          <td className="py-2 text-right font-mono font-bold text-white">
                            {(state.calibration.arenaWorld.latestProbMechanical * 100).toFixed(1)} %
                          </td>
                          <td className="py-2 text-right font-mono">
                            {state.calibration.arenaWorld.brierMechanical.toFixed(4)}
                          </td>
                          <td className="py-2 text-right font-mono font-bold text-emerald-300">
                            {(state.calibration.arenaWorld.bssMechanical * 100).toFixed(1)} %
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2 font-medium text-purple-300">Challenger ML (Logistique L2 Walk-Forward)</td>
                          <td className="py-2 text-right font-mono font-bold text-white">
                            {(state.calibration.arenaWorld.latestProbMlLogistic * 100).toFixed(1)} %
                          </td>
                          <td className="py-2 text-right font-mono">
                            {state.calibration.arenaWorld.brierMlLogistic.toFixed(4)}
                          </td>
                          <td className="py-2 text-right font-mono font-bold text-purple-300">
                            {(state.calibration.arenaWorld.bssMlLogistic * 100).toFixed(1)} %
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2 font-medium text-indigo-300">Comité IA Codex (Prospectif Live)</td>
                          <td className="py-2 text-right font-mono font-bold text-white">
                            {state.latestCommittee?.parsedOutput?.shadow_overlay?.prob_drop_3pct_10d !== undefined
                              ? `${(state.latestCommittee.parsedOutput.shadow_overlay.prob_drop_3pct_10d * 100).toFixed(1)} %`
                              : "Lancer Comité"}
                          </td>
                          <td className="py-2 text-right font-mono text-slate-400">
                            {state.calibration.liveProspective.brierCodexLive !== null
                              ? state.calibration.liveProspective.brierCodexLive.toFixed(4)
                              : "En attente J+10"}
                          </td>
                          <td className="py-2 text-right font-mono text-slate-400">Prospectif live</td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* V6.4 Uniform Mechanical Crash Stress Simulator (Educational) */}
          {state.radar && (
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-white">
                  Simulateur de Krach en Euros — Scénario mécanique uniforme (hors dividendes/fiscalité)
                </h3>
                <span className="text-[11px] text-slate-500">Illustre un risque mécanique, ne prédit pas l&apos;avenir (AMF)</span>
              </div>
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 text-slate-400">
                    <tr>
                      <th className="py-2">Niveau de capital PEA</th>
                      <th className="py-2 text-right">Choc -20 % (Perte / Restant)</th>
                      <th className="py-2 text-right">Choc -35 % (Perte / Restant)</th>
                      <th className="py-2 text-right">Choc -50 % (Perte / Restant)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {state.radar.crashScenarios.map((row) => (
                      <tr key={row.capitalLabel}>
                        <td className="py-2 font-medium text-white">{row.capitalLabel}</td>
                        <td className="py-2 text-right font-mono">
                          <span className="text-amber-300">{row.shock20.lossEur} €</span>{" "}
                          <span className="text-slate-400">/ {row.shock20.remainingEur} €</span>
                        </td>
                        <td className="py-2 text-right font-mono">
                          <span className="text-orange-300">{row.shock35.lossEur} €</span>{" "}
                          <span className="text-slate-400">/ {row.shock35.remainingEur} €</span>
                        </td>
                        <td className="py-2 text-right font-mono">
                          <span className="text-red-400">{row.shock50.lossEur} €</span>{" "}
                          <span className="text-slate-400">/ {row.shock50.remainingEur} €</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {state.latestBacktest?.report && (
            <>
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                  <h3 className="text-sm font-semibold text-white">
                    Gate Phase 0 (SMA200) —{" "}
                    <span className={state.latestBacktest.report.gatePassed ? "text-emerald-400" : "text-red-400"}>
                      {state.latestBacktest.report.gatePassed ? "FRANCHI" : "FERMÉ"}
                    </span>
                  </h3>
                  <ul className="mt-3 space-y-2 text-xs">
                    {state.latestBacktest.report.gateChecks.map((c, idx) => (
                      <li key={idx} className="flex items-start gap-2">
                        {c.passed ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                        ) : (
                          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                        )}
                        <div>
                          <div className="font-medium text-slate-200">{c.label}</div>
                          <div className="text-slate-400">{c.detail}</div>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                  <h3 className="text-sm font-semibold text-white">
                    Ablation Volatilité RV20 —{" "}
                    <span className={state.latestBacktest.report.rv20Promoted ? "text-emerald-400" : "text-amber-400"}>
                      {state.latestBacktest.report.rv20Promoted ? "PROMU" : "RESTE EN SHADOW"}
                    </span>
                  </h3>
                  <ul className="mt-3 space-y-2 text-xs">
                    {state.latestBacktest.report.rv20Checks.map((c, idx) => (
                      <li key={idx} className="flex items-start gap-2">
                        {c.passed ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                        ) : (
                          <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                        )}
                        <div>
                          <div className="font-medium text-slate-200">{c.label}</div>
                          <div className="text-slate-400">{c.detail}</div>
                        </div>
                      </li>
                    ))}
                  </ul>
                  {state.latestBacktest.report.sourceNote && (
                    <p className="mt-4 text-[11px] text-slate-500">{state.latestBacktest.report.sourceNote}</p>
                  )}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
                <h3 className="mb-3 text-sm font-semibold text-white">Duel des 6 Portefeuilles (Net de Frais)</h3>
                <BacktestComparisonChart
                  wpea={state.latestBacktest.report.portfolios.wpea1x.equityCurve}
                  staticGlide={state.latestBacktest.report.portfolios.staticGlidepath.equityCurve}
                  v6={state.latestBacktest.report.portfolios.smaRedDefensive.equityCurve}
                  lqq={state.latestBacktest.report.portfolios.lqqShadow.equityCurve}
                />
                <div className="mt-5 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-slate-800 text-slate-400">
                      <tr>
                        <th className="py-2">Portefeuille</th>
                        <th className="py-2 text-right">Capital Final</th>
                        <th className="py-2 text-right">CAGR</th>
                        <th className="py-2 text-right">Max Drawdown</th>
                        <th className="py-2 text-right">Calmar</th>
                        <th className="py-2 text-right">Sortino</th>
                        <th className="py-2 text-right">Frais</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {Object.values(state.latestBacktest.report.portfolios).map((p) => (
                        <tr key={p.name}>
                          <td className="py-2 font-medium text-white">{p.name}</td>
                          <td className="py-2 text-right font-semibold text-emerald-300">
                            {fmtNumEur(p.finalCapitalEur)}
                          </td>
                          <td className="py-2 text-right">{(p.cagr * 100).toFixed(2)} %</td>
                          <td className="py-2 text-right text-red-300">{(p.maxDrawdown * 100).toFixed(1)} %</td>
                          <td className="py-2 text-right">{p.calmar.toFixed(2)}</td>
                          <td className="py-2 text-right">{p.sortino.toFixed(2)}</td>
                          <td className="py-2 text-right text-slate-400">{fmtNumEur(p.totalFeesEur)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* TAB 6: COMMITTEE IA, EMOTIONS & STUDIO .MD */}
      {tab === "studio" && (
        <div className="space-y-6">
          {/* Latest Codex Committee Output */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-semibold text-white">Dernier Rapport du Comité IA (Codex CLI)</h2>
              {state.latestCommittee && (
                <span className="font-mono text-[11px] text-slate-400">
                  {state.latestCommittee.model_name} • {state.latestCommittee.created_at.slice(0, 16)}
                </span>
              )}
            </div>
            {!state.latestCommittee?.parsedOutput ? (
              <p className="mt-3 text-xs text-slate-400">
                Clique sur « Lancer Comité Codex » en haut pour générer l&apos;audit Actus, Risque, Coaching Émotionnel & Shadow Overlay.
              </p>
            ) : (
              <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4">
                  <div className="text-xs font-bold text-amber-300">Agent 02 — Risk & Data Audit</div>
                  <div className="mt-2 text-xs text-slate-200">
                    Intégrité données :{" "}
                    <strong>{state.latestCommittee.parsedOutput.risk_audit.data_integrity_ok ? "OK" : "ALERTE"}</strong>
                  </div>
                  <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-slate-400">
                    {state.latestCommittee.parsedOutput.risk_audit.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4">
                  <div className="text-xs font-bold text-sky-300">Agent 03 — Coach Émotionnel</div>
                  <div className="mt-2 text-xs font-semibold text-white">
                    Niveau : {state.latestCommittee.parsedOutput.behavioral_briefing.emotional_alert_level}
                  </div>
                  <p className="mt-1 text-xs text-slate-300">
                    {state.latestCommittee.parsedOutput.behavioral_briefing.anti_fomo_or_panic_note}
                  </p>
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-4">
                  <div className="text-xs font-bold text-purple-300">Agent 04 — Shadow Overlay (Simulateur / Brouillon)</div>
                  <div className="mt-2 text-xs text-white">
                    Avis simulé : <strong>{shadowLabelFr}</strong> (score{" "}
                    <strong>{state.latestCommittee.parsedOutput.shadow_overlay.shadow_score}</strong>, conviction{" "}
                    {state.latestCommittee.parsedOutput.shadow_overlay.conviction_0_100}/100)
                  </div>
                  <p className="mt-1 text-[11px] text-amber-300/90">
                    Mode brouillon uniquement : cet avis ne remplace jamais le verdict officiel du Cockpit.
                  </p>
                  <p className="mt-1 text-xs text-slate-400">
                    {state.latestCommittee.parsedOutput.shadow_overlay.rationale}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Weekly Emotional Check-in + Settings */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
              <h3 className="text-sm font-semibold text-white">Check-in Émotionnel Hebdomadaire (0–10)</h3>
              <div className="mt-4 space-y-3 text-xs">
                <div>
                  <div className="flex justify-between">
                    <span>Peur</span>
                    <strong>{fear}/10</strong>
                  </div>
                  <input type="range" min={0} max={10} value={fear} onChange={(e) => setFear(Number(e.target.value))} className="w-full" />
                </div>
                <div>
                  <div className="flex justify-between">
                    <span>Euphorie</span>
                    <strong>{euphoria}/10</strong>
                  </div>
                  <input type="range" min={0} max={10} value={euphoria} onChange={(e) => setEuphoria(Number(e.target.value))} className="w-full" />
                </div>
                <div>
                  <div className="flex justify-between">
                    <span>Impulsion (FOMO / envie d&apos;agir hors règle)</span>
                    <strong>{impulse}/10</strong>
                  </div>
                  <input type="range" min={0} max={10} value={impulse} onChange={(e) => setImpulse(Number(e.target.value))} className="w-full" />
                </div>
                <input
                  type="text"
                  placeholder="Note libre de discipline..."
                  value={emoNote}
                  onChange={(e) => setEmoNote(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                />
                <button
                  onClick={handleSaveEmotion}
                  disabled={busyAction !== null}
                  className="rounded-lg bg-sky-600 px-4 py-2 text-xs font-semibold text-white hover:bg-sky-500"
                >
                  Enregistrer le score de la semaine
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
              <h3 className="text-sm font-semibold text-white">Réglages & Manifeste SHA-256</h3>
              <div className="mt-4 space-y-3 text-xs">
                <div>
                  <label className="block text-slate-400">
                    Clé API FRED gratuite (ALFRED){" "}
                    {state.config.fred_api_key_configured ? "• Configurée ✓" : "• Non configurée"}
                  </label>
                  <input
                    type="password"
                    placeholder="Colle ta clé gratuite FRED (optionnel)"
                    value={fredKey}
                    onChange={(e) => setFredKey(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-400">Modèle Codex CLI local</label>
                  <select
                    value={codexModel}
                    onChange={(e) => setCodexModel(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  >
                    <option value="gpt-5.6-sol">gpt-5.6-sol (Recommandé)</option>
                    <option value="gpt-5.6-terra">gpt-5.6-terra</option>
                    <option value="gpt-5.6-luna">gpt-5.6-luna</option>
                  </select>
                </div>
                <button
                  onClick={handleSaveSettings}
                  disabled={busyAction !== null}
                  className="rounded-lg bg-slate-700 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-600"
                >
                  Sauvegarder les réglages
                </button>
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 font-mono text-[11px] text-slate-400">
                  Manifest SHA-256 : {String(state.config.manifest_hash ?? "")}
                </div>
              </div>
            </div>
          </div>

          {/* Markdown Agents & Skills Viewer */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-5">
            <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-white">
              <BookOpen className="h-4 w-4 text-blue-400" /> Agents & Skills `.md` actifs
            </h3>
            <div className="flex flex-wrap gap-2">
              {state.markdownFiles.map((f) => (
                <button
                  key={f.path}
                  onClick={() => setSelectedMd(f.path)}
                  className={`rounded-md px-2.5 py-1 font-mono text-[11px] ${
                    selectedMd === f.path
                      ? "bg-blue-600 text-white"
                      : "border border-slate-800 bg-slate-950 text-slate-400 hover:text-white"
                  }`}
                >
                  {f.path}
                </button>
              ))}
            </div>
            <pre className="mt-3 max-h-80 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-4 font-mono text-xs whitespace-pre-wrap text-slate-300">
              {state.markdownFiles.find((f) => f.path === selectedMd)?.content ?? ""}
            </pre>
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
