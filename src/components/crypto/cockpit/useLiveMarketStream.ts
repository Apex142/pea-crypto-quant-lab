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

/**
 * Observer Hook: resilient Binance Public Spot WebSocket (0 API quota) with
 * exponential backoff auto-reconnect + jitter, freshness tracking, and 90s +/-1.5% impulse detection.
 */
export function useLiveMarketStream(opts: UseLiveMarketStreamOptions) {
  const [livePrices, setLivePrices] = useState<Record<string, number>>({});
  const [livePriceChanges, setLivePriceChanges] = useState<Record<string, number>>({});
  const [wsConnected, setWsConnected] = useState(false);
  const [lastTickAt, setLastTickAt] = useState<number>(0);

  const baselineRef = useRef<Record<string, { price: number; at: number }>>({});
  const lastTriggerRef = useRef<number>(0);
  const onImpulseRef = useRef(opts.onImpulseTrigger);
  const onCycleRef = useRef(opts.onTriggerCycle);
  onImpulseRef.current = opts.onImpulseTrigger;
  onCycleRef.current = opts.onTriggerCycle;

  useEffect(() => {
    const extra = opts.openSymbolsKey ? opts.openSymbolsKey.split(",").filter(Boolean) : [];
    const unique = Array.from(new Set([...BASE_SYMBOLS, ...extra])).slice(0, 18);
    const streams = unique.map((s) => `${s}usdt@miniTicker`).join("/");

    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      try {
        ws = new WebSocket(`wss://data-stream.binance.vision/stream?streams=${streams}`);
        ws.onopen = () => {
          attempt = 0;
          setWsConnected(true);
        };
        ws.onerror = () => {
          setWsConnected(false);
        };
        ws.onclose = () => {
          setWsConnected(false);
          if (!disposed) {
            const backoff = Math.min(30_000, 1500 * Math.pow(2, Math.min(attempt, 4)));
            const jitter = Math.round(Math.random() * 600);
            attempt++;
            reconnectTimer = setTimeout(connect, backoff + jitter);
          }
        };
        ws.onmessage = (ev) => {
          try {
            const parsed = JSON.parse(ev.data) as { data?: { s?: string; c?: string; o?: string } };
            const sym = parsed.data?.s?.replace(/USDT$/, "");
            const price = Number(parsed.data?.c);
            const open24 = Number(parsed.data?.o);
            if (!sym || !Number.isFinite(price) || price <= 0) return;

            const nowMs = Date.now();
            setLastTickAt(nowMs);
            setLivePrices((prev) => (prev[sym] === price ? prev : { ...prev, [sym]: price }));
            if (Number.isFinite(open24) && open24 > 0) {
              const chg24 = Number((((price - open24) / open24) * 100).toFixed(2));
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
          } catch {
            // ignore malformed tick
          }
        };
      } catch {
        setWsConnected(false);
      }
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, [opts.openSymbolsKey, opts.autoPilotOnRef, opts.busyRef, opts.soundOnRef]);

  return { livePrices, livePriceChanges, wsConnected, lastTickAt };
}
