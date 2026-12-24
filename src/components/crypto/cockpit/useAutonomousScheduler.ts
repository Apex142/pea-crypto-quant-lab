"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { BrainMode, CycleProgressState } from "./cockpit-utils";
import { consumeSseStream } from "./sse-reader";
import { autonomousCountdownSec, nextAutonomousRunAt, patchAutonomousControl } from "./autonomous-schedule";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function useAutonomousScheduler(onRefreshGlobal: () => Promise<void>) {
  const [live, setLive] = useState<any>(null);
  const [signals, setSignals] = useState<any[]>([]);
  const [lastActions, setLastActions] = useState<string[]>([]);
  const [aiCycles, setAiCycles] = useState<any[]>([]);
  const [mlSummary, setMlSummary] = useState<any>(null);
  const [quantMetrics, setQuantMetrics] = useState<any>(null);
  const [brainMode, setBrainMode] = useState<BrainMode>("AUTO");
  const [aiCadenceMin, setAiCadenceMin] = useState<number>(5);
  const [autoPilotOn, setAutoPilotOn] = useState(false);
  const [cloudConfigured, setCloudConfigured] = useState(false);
  const [lastRunAtIso, setLastRunAtIso] = useState<string | null>(null);
  const [countdownSec, setCountdownSec] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [progress, setProgress] = useState<CycleProgressState>({ active: false, pct: 0, logs: [] });

  const busyRef = useRef<string | null>(null);
  busyRef.current = busy;
  const autoPilotOnRef = useRef<boolean>(false);
  autoPilotOnRef.current = autoPilotOn;
  const onRefreshRef = useRef(onRefreshGlobal);
  onRefreshRef.current = onRefreshGlobal;
  const runCycleRef = useRef<(fresh?: boolean, enable?: boolean) => Promise<void>>(async () => {});
  const refreshingLive = useRef(false);

  const fetchLive = useCallback(async (refresh = false) => {
    if (busyRef.current || refreshingLive.current) return;
    refreshingLive.current = true;
    try {
      const res = await fetch(`/api/crypto/live?refresh=${refresh ? "1" : "0"}`, { cache: "no-store" });
      if (res.ok) setLive(await res.json());
      if (busyRef.current) return;
      const autoRes = await fetch("/api/crypto/autonomous", { cache: "no-store" });
      if (autoRes.ok) {
        const ad = await autoRes.json();
        setAiCycles(ad.cycles ?? []);
        if (ad.mlSummary) setMlSummary(ad.mlSummary);
        if (ad.quantMetrics) setQuantMetrics(ad.quantMetrics);
        if (ad.controlState) {
          setAutoPilotOn(Boolean(ad.controlState.enabled));
          if (["AUTO", "CODEX", "GEMINI", "QUANT"].includes(ad.controlState.brain)) {
            setBrainMode(ad.controlState.brain);
          }
          if (typeof ad.controlState.cadenceMin === "number") setAiCadenceMin(ad.controlState.cadenceMin);
          setLastRunAtIso(ad.controlState.lastRunAt ?? null);
        }
        if (Array.isArray(ad.lastSignals) && ad.lastSignals.length > 0) {
          setSignals(ad.lastSignals);
        }
        if (ad.cloudSync) setCloudConfigured(Boolean(ad.cloudSync.configured));
      }
    } catch {
      // ignore transient network glitches
    } finally {
      refreshingLive.current = false;
    }
  }, []);

  const syncControlStateToServer = useCallback(
    async (patch: { enabled?: boolean; brain?: BrainMode; cadenceMin?: number }) => {
      try {
        await patchAutonomousControl(patch);
      } catch (error) {
        await fetchLive(false); // Restore the server's state after an optimistic UI update failed.
        setMsg(`Erreur : ${error instanceof Error ? error.message : "Échec sauvegarde du contrôle autonome"}`);
      }
    },
    [fetchLive]
  );

  const runAutonomousCycle = useCallback(
    async (startFresh100 = false, enableAutonomous?: boolean) => {
      if (busyRef.current) return;
      busyRef.current = "cycle";
      setBusy("cycle");
      const ts = () => new Date().toLocaleTimeString("fr-FR", { hour12: false });
      setProgress({
        active: true,
        pct: 3,
        logs: [`[${ts()}] Démarrage du cycle autonome (${brainMode})${startFresh100 ? " avec capital 100 $" : ""}...`],
      });
      setMsg(null);
      try {
        const res = await fetch("/api/crypto/autonomous", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            preferredBrain: brainMode,
            startFresh100,
            enableAutonomous,
            cadenceMin: aiCadenceMin,
          }),
        });
        if (!res.ok || !res.body) throw new Error(`Erreur serveur HTTP ${res.status}`);

        await consumeSseStream(res.body, {
          onProgress: (payload) =>
            setProgress((p) => ({
              active: true,
              pct: payload.pct ?? p.pct,
              logs: [...p.logs.slice(-14), `[${ts()}] ${payload.detail}`],
            })),
          onResult: async (payload) => {
            setLive(payload);
            setSignals(payload.signals ?? []);
            setLastActions(payload.actionsExecuted ?? []);
            setAiCycles(payload.cycles ?? []);
            if (payload.mlSummary) setMlSummary(payload.mlSummary);
            if (payload.quantMetrics) setQuantMetrics(payload.quantMetrics);
            setLastRunAtIso(payload.controlState?.lastRunAt ?? new Date().toISOString());
            const cash = payload.portfolio?.cashUsd;
            const equity = payload.portfolio?.totalEquityUsd;
            const capital = Number.isFinite(cash) && Number.isFinite(equity)
              ? ` • ${cash.toFixed(2)} $ disponibles sur ${equity.toFixed(2)} $` : "";
            const st = payload.contextStats;
            setMsg(
              `Agent Autonome (${payload.brainUsed}) : ${payload.ordersExecuted} ordre(s) • Régime ${payload.regime}${capital} • Contexte : ${st?.candidatesAnalyzed ?? 0} cryptos, ${st?.orderbooksFetched ?? 0} carnets, ${st?.newsCount ?? 0} actus.`
            );
            await onRefreshRef.current();
          },
          onError: (errMsg) => {
            throw new Error(errMsg);
          },
        });
      } catch (e) {
        const errTxt = e instanceof Error ? e.message : "Erreur cycle autonome";
        setMsg(`Erreur : ${errTxt}`);
        setProgress((p) => ({
          active: false,
          pct: p.pct,
          logs: [...p.logs.slice(-14), `[${ts()}] ✗ ${errTxt}`],
        }));
      } finally {
        busyRef.current = null;
        setBusy(null);
        setProgress((p) => ({ ...p, active: false }));
      }
    },
    [brainMode, aiCadenceMin]
  );
  runCycleRef.current = runAutonomousCycle;

  useEffect(() => {
    fetchLive(false);
    const t = setInterval(() => fetchLive(false), 25_000);
    return () => clearInterval(t);
  }, [fetchLive]);

  useEffect(() => {
    if (!autoPilotOn || (cloudConfigured && !lastRunAtIso)) {
      setCountdownSec(null);
      return;
    }
    let deadlineMs = nextAutonomousRunAt({ cadenceMin: aiCadenceMin, lastRunAtIso, fallbackAnchorMs: Date.now() });
    const tick = () => {
      const nowMs = Date.now();
      const remSec = autonomousCountdownSec(deadlineMs, nowMs);
      setCountdownSec(remSec);
      // Cloud scheduling belongs to the external cron; the browser schedules local runs only.
      if (!cloudConfigured && remSec <= 0 && !busyRef.current && autoPilotOnRef.current) {
        deadlineMs = nextAutonomousRunAt({ cadenceMin: aiCadenceMin, lastRunAtIso: null, fallbackAnchorMs: nowMs });
        runCycleRef.current(false);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [autoPilotOn, aiCadenceMin, lastRunAtIso, cloudConfigured]);

  return {
    live, signals, lastActions, aiCycles, mlSummary, quantMetrics,
    brainMode, setBrainMode, aiCadenceMin, setAiCadenceMin,
    autoPilotOn, setAutoPilotOn, cloudConfigured, countdownSec, lastRunAtIso,
    busy, busyRef, autoPilotOnRef, msg, progress,
    fetchLive, runAutonomousCycle, runCycleRef, syncControlStateToServer,
  };
}
