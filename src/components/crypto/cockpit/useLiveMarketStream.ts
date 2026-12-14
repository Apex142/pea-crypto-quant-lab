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
  "wss://data-stream.binance.vision/stream?streams=",
  "wss://stream.binance.com/stream?streams=",
  "wss://stream.binance.com:9443/stream?streams=",
];

export type MarketPriceFeed = "websocket" | "rest" | "offline";

export function useLiveMarketStream(opts: UseLiveMarketStreamOptions) {
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});
  const [livePriceChanges, setLivePriceChanges] = useState<Record<string, number>>({});
  const [priceFeed, setPriceFeed] = useState<MarketPriceFeed>("offline");
  const [lastTickAt, setLastTickAt] = useState<number>(0);

  const baselineRef = useRef<Record<string, { price: number; at: number }>>({});
  const lastTriggerRef = useRef<number>(0);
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
    let lastSocketActivity = 0;
    let restPoll: AbortController | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let attempt = 0;
    let hostIndex = 0;

    const applyTick = (sym: string, price: number, chg24: number | null) => {
      const nowMs = Date.now();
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
      hostIndex = (hostIndex + 1) % WS_HOSTS.length;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, backoff + jitter);
    };

    const connect = () => {
      if (disposed || ws || reconnectTimer) return;
      const host = WS_HOSTS[hostIndex];
      try {
        const sock = new WebSocket(`${host}${streams}`);
        ws = sock;
        lastSocketActivity = Date.now();
        sock.onopen = () => {
          if (ws === sock) lastSocketActivity = Date.now();
        };
        sock.onclose = () => {
          if (ws !== sock) return;
          ws = null;
          setPriceFeed((feed) => feed === "websocket" ? "offline" : feed);
          scheduleReconnect();
          void pollRestFallback();
        };
        sock.onmessage = (ev) => {
          if (disposed || ws !== sock) return;
          try {
            const parsed = JSON.parse(ev.data) as { data?: { s?: string; c?: string; o?: string } };
            const sym = parsed.data?.s?.replace(/USDT$/, "");
            const price = Number(parsed.data?.c);
            const open24 = Number(parsed.data?.o);
            if (!sym || !Number.isFinite(price) || price <= 0) return;
            const chg24 = Number.isFinite(open24) && open24 > 0 ? Number((((price - open24) / open24) * 100).toFixed(2)) : null;
            lastSocketActivity = Date.now();
            attempt = 0;
            restPoll?.abort();
            setPriceFeed("websocket");
            applyTick(sym, price, chg24);
          } catch { /* ignore malformed tick */ }
        };
      } catch {
        scheduleReconnect();
      }
    };

    const socketIsFresh = () => ws?.readyState === WebSocket.OPEN && Date.now() - lastSocketActivity < 20_000;
    const pollRestFallback = async () => {
      if (disposed || socketIsFresh()) return;
      if (ws && ws.readyState < WebSocket.CLOSING && Date.now() - lastSocketActivity >= 25_000) {
        ws.close(1000, "Stale market stream");
      }
      if (restPoll) return;
      const request = new AbortController();
      restPoll = request;
      const timeout = setTimeout(() => request.abort(), 4500);
      let received = false;
      try {
        const res = await fetch(`https://data-api.binance.vision/api/v3/ticker/24hr?symbols=${restSymbolsParam}`, { signal: request.signal });
        if (!res.ok) return;
        const rows = (await res.json()) as Array<{ symbol?: string; lastPrice?: string; priceChangePercent?: string }>;
        if (disposed || request.signal.aborted || socketIsFresh() || !Array.isArray(rows)) return;
        for (const r of rows) {
          const sym = r.symbol?.replace(/USDT$/, "");
          const price = Number(r.lastPrice);
          const chg = Number(r.priceChangePercent);
          if (sym && Number.isFinite(price) && price > 0) {
            received = true;
            applyTick(sym, price, Number.isFinite(chg) ? Number(chg.toFixed(2)) : null);
          }
        }
      } catch { /* the next poll can retry */ } finally {
        clearTimeout(timeout);
        restPoll = null;
        if (!disposed && !socketIsFresh()) {
          setPriceFeed(received ? "rest" : "offline");
        }
      }
    };

    const handleWake = () => {
      if (disposed || document.visibilityState === "hidden") return;
      connect();
      void pollRestFallback();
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
      restPoll?.abort();
      const previous = ws;
      ws = null;
      if (previous && previous.readyState < WebSocket.CLOSING) previous.close(1000);
    };
  }, [extraSorted, opts.autoPilotOnRef, opts.busyRef, opts.soundOnRef]);

  return { livePrices, livePriceChanges, priceFeed, wsConnected: priceFeed === "websocket", lastTickAt };
}
