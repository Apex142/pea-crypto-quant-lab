"use client";

import { MutableRefObject, useEffect, useRef } from "react";
import { fmtUsd, LiveBannerAlert, playAlertTone } from "./cockpit-utils";

/* eslint-disable @typescript-eslint/no-explicit-any */
export function useLivePositionAlerts(params: {
  hasProj: boolean;
  liveTotalEquityUsd: number;
  profitUsd: number;
  profitPct: number;
  livePositions: any[];
  autoPilotOnRef: MutableRefObject<boolean>;
  busyRef: MutableRefObject<string | null>;
  soundOnRef: MutableRefObject<boolean>;
  onAlert: (alert: LiveBannerAlert) => void;
  onTriggerCycle: () => void;
}): void {
  const lastProfitZoneRef = useRef<"UP" | "DOWN" | "FLAT">("FLAT");
  const lastPosTriggerRef = useRef(0);
  const {
    hasProj,
    liveTotalEquityUsd,
    profitUsd,
    profitPct,
    livePositions,
    autoPilotOnRef,
    busyRef,
    soundOnRef,
    onAlert,
    onTriggerCycle,
  } = params;

  useEffect(() => {
    if (!hasProj || liveTotalEquityUsd <= 0) return;
    const nextZone: "UP" | "DOWN" | "FLAT" = profitUsd >= 0.01 ? "UP" : profitUsd <= -0.01 ? "DOWN" : "FLAT";
    if (nextZone !== "FLAT" && nextZone !== lastProfitZoneRef.current) {
      lastProfitZoneRef.current = nextZone;
      onAlert({
        tone: nextZone === "UP" ? "gain" : "loss",
        text:
          nextZone === "UP"
            ? `🟢 EN GAIN EN DIRECT : +${fmtUsd(profitUsd)} (+${profitPct.toFixed(2)} %) !`
            : `🔴 EN PERTE EN DIRECT : ${fmtUsd(profitUsd)} (${profitPct.toFixed(2)} %) — ${
                livePositions.length > 0 ? "surveillance des stops active." : "100 % en cash (protection du capital active)."
              }`,
      });
      if (soundOnRef.current) playAlertTone(nextZone === "UP" ? "gain" : "loss");
    }

    const nowMs = Date.now();
    if (autoPilotOnRef.current && !busyRef.current && nowMs - lastPosTriggerRef.current > 90_000) {
      for (const p of livePositions) {
        const stop = Number(p.stopLossUsd ?? 0);
        const distStopPct = stop > 0 && p.lastPriceUsd > 0 ? (Math.abs(p.lastPriceUsd - stop) / p.lastPriceUsd) * 100 : 99;
        if (distStopPct <= 0.8 || p.unrealizedPnlPct >= 10) {
          lastPosTriggerRef.current = nowMs;
          onAlert({
            tone: p.unrealizedPnlPct >= 10 ? "gain" : "trigger",
            text:
              p.unrealizedPnlPct >= 10
                ? `🚀 ${p.symbol} atteint +${p.unrealizedPnlPct} % → sécurisation IA immédiate !`
                : `⚠ ${p.symbol} proche de son stop (${distStopPct.toFixed(2)} %) → vérification IA immédiate !`,
          });
          if (soundOnRef.current) playAlertTone(p.unrealizedPnlPct >= 10 ? "gain" : "trigger");
          onTriggerCycle();
          break;
        }
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveTotalEquityUsd]);
}
