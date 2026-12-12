"use client";

import { useEffect, useRef, useState } from "react";
import { LiveBannerAlert, playAlertTone } from "./cockpit-utils";

interface UseLiveMarketStreamOptions {
  openSymbolsKey: string;
  autoPilotOnRef: React.RefObject<boolean>;
  busyRef: React.RefObject<string | null>;
  soundOnRef: React.RefObject<boolean>;
  onImpulseTrigger: (alert: LiveBannerAlert) => void;
  onTriggerCycle: () => void;
}

const BASE_SYMBOLS = ["btc", "eth", "sol", "sui", "pepe", "render", "doge", "avax", "link", "aave"];
const WS_HOSTS = [
  "wss://stream.binance.com:443/stream?streams=",
  "wss://data-stream.binance.vision/stream?streams=",
  "wss://stream.binance.com:9443/stream?streams=",
];

/**
 * Observer Hook (<= 200 lines): resilient Binance Public Spot stream (0 API quota) with
 * 3 rotating WS endpoints (port 443 first), instant reconnect on tab visibility/online,
 * 25s stale-socket watchdog, automatic 5s REST fallback, and 90s +/-1.5% impulse detection.
 */
export function useLiveMarketStream(opts: UseLiveMarketStreamOptions) {
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});
  const [livePriceChanges, setLivePriceChanges] = useState<Record<string, number>>({});
  const [wsConnected, setWsConnected] = useState(false);
  const [lastTickAt, setLastTickAt] = useState<number>(0);

  const baselineRef = useRef<Record<string, { price: number; at: number }>>({});
  const lastTriggerRef = useRef<number>(0);
  const lastTickRef = useRef<number>(0);
  const onImpulseRef = useRef(opts.onImpulseTrigger);
  const onCycleRef = useRef(opts.onTriggerCycle);
  onImpulseRef.current = opts.onImpulseTrigger;
  onCycleRef.current = opts.onTriggerCycle;

  const extraSorted = opts.openSymbolsKey
    ? Array.from(new Set(opts.openSymbolsKey.toLowerCase().split(",").filter(Boolean))).sort().join(",")
    : "";

  useEffect(() => {
    const extra = extraSorted ? extraSorted.split(",") : [];
    const unique = Array.from(new Set([...BASE_SYMBOLS, ...extra])).slice(0, 18);
    const streams = unique.map((s) => `${s}usdt@miniTicker`).join("/");
    const restSymbolsParam = encodeURIComponent(JSON.stringify(unique.map((s) => `${s.toUpperCase()}USDT`)));

    let ws: WebSocket | null = null;
    let wsOpen = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let attempt = 0;

    const applyTick = (sym: string, price: number, chg24: number | null) => {
      const nowMs = Date.now();
      lastTickRef.current = nowMs;
      setLastTickAt(nowMs);
      setLivePrices((prev) => (prev[sym] === price ? prev : { ...prev, [sym]: price }));
      if (chg24 !== null && Number.isFinite(chg24)) {
        setLivePriceChanges((prev) => (prev[sym] === chg24 ? prev : { ...prev, [sym]: chg24 }));
      }
      const base = baselineRef.current[sym];
      if (!base || nowMs - base.at > 90_000) {
        baselineRef.current[sym] = { price, at: nowMs };
      } else {
        const movePct = ((price - base.price) / base.price) * 100;
        if (Math.abs(movePct) >= 1.5 && nowMs - lastTriggerRef.current > 90_000 && !opts.busyRef.current) {
          lastTriggerRef.current = nowMs;
          baselineRef.current[sym] = { price, at: nowMs };
          onImpulseRef.current({
            tone: "trigger",
            text: `⚡ Impulsion Algo détectée sur ${sym} (${movePct >= 0 ? "+" : ""}${movePct.toFixed(2)} % en <90s) → déclenchement IA immédiat !`,
          });
          if (opts.soundOnRef.current) playAlertTone("trigger");
          if (opts.autoPilotOnRef.current) onCycleRef.current();
        }
      }
    };

    const scheduleReconnect = () => {
      if (disposed || reconnectTimer) return;
      const backoff = Math.min(12_000, 1200 * Math.pow(1.8, Math.min(attempt, 4)));
      const jitter = Math.round(Math.random() * 400);
      attempt++;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, backoff + jitter);
    };

    const connect = () => {
      if (disposed) return;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      try { ws?.close(); } catch { /* ignore */ }
      const host = WS_HOSTS[attempt % WS_HOSTS.length];
      try {
        const sock = new WebSocket(`${host}${streams}`);
        ws = sock;
        sock.onopen = () => {
          if (disposed || ws !== sock) return;
          wsOpen = true;
          attempt = 0;
          lastTickRef.current = Date.now();
          setWsConnected(true);
        };
        sock.onerror = () => {
          if (ws === sock) { wsOpen = false; try { sock.close(); } catch { /* ignore */ } }
        };
        sock.onclose = () => {
          if (ws !== sock) return;
          wsOpen = false;
          if (!disposed) {
            setWsConnected(Date.now() - lastTickRef.current < 12_000);
            scheduleReconnect();
          }
        };
        sock.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(ev.data) as { data?: { s?: string; c?: string; o?: string } };
            const sym = parsed.data?.s?.replace(/USDT$/, "");
            const price = Number(parsed.data?.c);
            const open24 = Number(parsed.data?.o);
            if (!sym || !Number.isFinite(price) || price <= 0) return;
            const chg24 = Number.isFinite(open24) && open24 > 0 ? Number((((price - open24) / open24) * 100).toFixed(2)) : null;
            applyTick(sym, price, chg24);
          } catch { /* ignore malformed tick */ }
        };
      } catch {
        wsOpen = false;
        scheduleReconnect();
      }
    };

    // Automatic 5s REST fallback when WS is closed or stale + 25s stale-socket watchdog
    const pollRestFallback = async () => {
      if (disposed || (wsOpen && Date.now() - lastTickRef.current < 20_000)) return;
      if (wsOpen && Date.now() - lastTickRef.current >= 25_000) {
        wsOpen = false;
        connect();
      }
      try {
        const res = await fetch(`https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${restSymbolsParam}`);
        if (!res.ok) return;
        const rows = (await res.json()) as Array<{ symbol?: string; lastPrice?: string; priceChangePercent?: string }>;
        if (!Array.isArray(rows) || rows.length === 0) return;
        for (const r of rows) {
          const sym = r.symbol?.replace(/USDT$/, "");
          const price = Number(r.lastPrice);
          const chg = Number(r.priceChangePercent);
          if (sym && Number.isFinite(price) && price > 0) applyTick(sym, price, Number.isFinite(chg) ? Number(chg.toFixed(2)) : null);
        }
        if (!disposed) setWsConnected(true);
      } catch { /* silent fallback */ }
    };

    const handleWake = () => {
      if (disposed || document.visibilityState === "hidden") return;
      if (!wsOpen || Date.now() - lastTickRef.current > 15_000) {
        attempt = 0;
        connect();
        void pollRestFallback();
      }
    };

    connect();
    const fallbackInterval = setInterval(() => void pollRestFallback(), 5_000);
    document.addEventListener("visibilitychange", handleWake);
    window.addEventListener("online", handleWake);

    return () => {
      disposed = true;
      clearInterval(fallbackInterval);
      document.removeEventListener("visibilitychange", handleWake);
      window.removeEventListener("online", handleWake);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try { ws?.close(); } catch { /* ignore */ }
    };
  }, [extraSorted, opts.autoPilotOnRef, opts.busyRef, opts.soundOnRef]);

  return { livePrices, livePriceChanges, wsConnected, lastTickAt };
}
