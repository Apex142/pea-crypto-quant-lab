"use client";

import React, { useEffect, useRef, useState } from "react";
import MascotChatOverlay from "./MascotChatOverlay";
import {
  computeLivePortfolioMark,
  firstCleanSentence,
  fmtLocalTime,
  LiveBannerAlert,
  LiveChartTick,
} from "./cockpit/cockpit-utils";
import { useLiveMarketStream } from "./cockpit/useLiveMarketStream";
import { useAutonomousScheduler } from "./cockpit/useAutonomousScheduler";
import { useLivePositionAlerts } from "./cockpit/useLiveAlerts";
import LiveEquityBanner from "./cockpit/LiveEquityBanner";
import LiveEquityChartCard from "./cockpit/LiveEquityChartCard";
import LivePositionsAndSignals from "./cockpit/LivePositionsAndSignals";
import LiveAiJournalAndMl from "./cockpit/LiveAiJournalAndMl";
import { LiveBacktestValidatorCard } from "./cockpit/LiveBacktestValidatorCard";
import { LiveSocialMoodBar } from "./cockpit/LiveSocialMoodBar";

/* eslint-disable @typescript-eslint/no-explicit-any */
interface LiveCockpitProps {
  onOpenAsset: (assetKey: string) => void;
  onRefreshGlobal: () => Promise<void>;
}

/**
 * Facade Component (<= 200 lines): composes resilient WebSocket Observer,
 * Server-Synced Autonomous Scheduler, 5-second honest heartbeat Equity Curve,
 * Position Alerts Observer, and SOLID presentational panels.
 */
export default function LiveProfitCockpit({ onOpenAsset, onRefreshGlobal }: LiveCockpitProps) {
  const [liveChartTicks, setLiveChartTicks] = useState<LiveChartTick[]>([]);
  const [liveBannerAlert, setLiveBannerAlert] = useState<LiveBannerAlert | null>(null);
  const [soundOn, setSoundOn] = useState(true);
  const soundOnRef = useRef(true);
  soundOnRef.current = soundOn;

  const sched = useAutonomousScheduler(onRefreshGlobal);
  const proj = sched.live?.portfolio;
  const openSymbolsKey = (proj?.positions ?? [])
    .map((p: any) => String(p.symbol).toLowerCase())
    .sort()
    .join(",");

  const stream = useLiveMarketStream({
    openSymbolsKey,
    autoPilotOnRef: sched.autoPilotOnRef,
    busyRef: sched.busyRef,
    soundOnRef,
    onImpulseTrigger: setLiveBannerAlert,
    onTriggerCycle: () => sched.runCycleRef.current(false),
  });

  const { livePositions, livePositionsValueUsd, liveTotalEquityUsd, profitUsd, profitPct } =
    computeLivePortfolioMark(proj, stream.livePrices);

  const latestMetricsRef = useRef({ equity: 0, profit: 0 });
  latestMetricsRef.current = { equity: liveTotalEquityUsd, profit: profitUsd };
  const hasPortfolio = Boolean(proj);

  // Record immediate point whenever equity changes AND honest 5-second heartbeat tick so chart stays alive
  useEffect(() => {
    if (!hasPortfolio || liveTotalEquityUsd <= 0) return;
    const pushPoint = (eq: number, pr: number) => {
      const t = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
      setLiveChartTicks((prev) => {
        const last = prev[prev.length - 1];
        if (last && last.time === t && last.equity === eq) return prev;
        return [...prev.slice(-119), { time: t, equity: eq, profit: pr, ts: Date.now() }];
      });
    };
    pushPoint(liveTotalEquityUsd, profitUsd);
    const hb = setInterval(() => {
      if (latestMetricsRef.current.equity > 0) {
        pushPoint(latestMetricsRef.current.equity, latestMetricsRef.current.profit);
      }
    }, 5_000);
    return () => clearInterval(hb);
  }, [hasPortfolio, liveTotalEquityUsd, profitUsd]);

  useLivePositionAlerts({
    hasProj: Boolean(proj),
    liveTotalEquityUsd,
    profitUsd,
    profitPct,
    livePositions,
    autoPilotOnRef: sched.autoPilotOnRef,
    busyRef: sched.busyRef,
    soundOnRef,
    onAlert: setLiveBannerAlert,
    onTriggerCycle: () => sched.runCycleRef.current(false),
  });

  const histPoints: LiveChartTick[] = (sched.live?.equityHistory ?? []).map((pt: any) => {
    const ts = Date.parse(pt.recordedAt);
    const d = Number.isFinite(ts) ? new Date(ts) : null;
    const dateLabel = d ? `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${fmtLocalTime(pt.recordedAt)}` : fmtLocalTime(pt.recordedAt);
    return {
      time: fmtLocalTime(pt.recordedAt),
      dateLabel,
      ts: Number.isFinite(ts) ? ts : undefined,
      equity: pt.totalEquityUsd,
      profit: pt.profitUsd,
    };
  });
  const chartData = [...histPoints, ...liveChartTicks];

  return (
    <div className="space-y-4">
      <LiveEquityBanner
        proj={proj}
        livePrices={stream.livePrices}
        livePriceChanges={stream.livePriceChanges}
        priceFeed={stream.priceFeed}
        livePositionsValueUsd={livePositionsValueUsd}
        liveTotalEquityUsd={liveTotalEquityUsd}
        profitUsd={profitUsd}
        profitPct={profitPct}
        liveBannerAlert={liveBannerAlert}
        onDismissAlert={() => setLiveBannerAlert(null)}
        brainMode={sched.brainMode}
        onChangeBrain={(next) => {
          sched.setBrainMode(next);
          sched.syncControlStateToServer({ brain: next });
        }}
        aiCadenceMin={sched.aiCadenceMin}
        onChangeCadence={(next) => {
          sched.setAiCadenceMin(next);
          sched.syncControlStateToServer({ cadenceMin: next });
        }}
        autoPilotOn={sched.autoPilotOn}
        cloudConfigured={sched.cloudConfigured}
        countdownSec={sched.countdownSec}
        lastRunAtIso={sched.lastRunAtIso}
        busy={sched.busy}
        soundOn={soundOn}
        onToggleSound={() => setSoundOn((s) => !s)}
        onToggleAutoPilot={() => {
          if (!sched.autoPilotOn) {
            sched.setAutoPilotOn(true);
            sched.syncControlStateToServer({ enabled: true, brain: sched.brainMode, cadenceMin: sched.aiCadenceMin });
            sched.runAutonomousCycle(false, true);
          } else {
            sched.setAutoPilotOn(false);
            sched.syncControlStateToServer({ enabled: false });
          }
        }}
        onStartFresh100={() => {
          sched.setAutoPilotOn(true);
          sched.runAutonomousCycle(true, true);
        }}
        onRunOneCycle={() => sched.runAutonomousCycle(false)}
        onRefreshLive={() => sched.fetchLive(true)}
        progress={sched.progress}
        msg={sched.msg}
        lastActions={sched.lastActions}
      />

      <LiveEquityChartCard
        chartData={chartData}
        initialVirtualEquityUsd={proj?.initialVirtualEquityUsd}
        openPositionsCount={livePositions.length}
        wsConnected={stream.wsConnected}
        profitUsd={profitUsd}
        profitPct={profitPct}
        tracker={sched.live?.tracker30d}
      />

      <LiveSocialMoodBar />
      <LivePositionsAndSignals livePositions={livePositions} signals={sched.signals} onOpenAsset={onOpenAsset} />
      <LiveAiJournalAndMl aiCycles={sched.aiCycles} mlSummary={sched.mlSummary} quantMetrics={sched.quantMetrics} />
      <LiveBacktestValidatorCard />

      <MascotChatOverlay
        isThinking={sched.progress.active}
        latestOneLiner={
          sched.aiCycles[0]?.mascot_line ||
          firstCleanSentence(sched.aiCycles[0]?.market_thesis) ||
          "Salut ! Clique sur « Démarrer 100 $ » et je te résumerai chaque action en 1 phrase !"
        }
        cycleFeed={[...sched.aiCycles].reverse().map((c: any) => ({
          id: String(c.id),
          text: c.mascot_line || firstCleanSentence(c.market_thesis),
          time: fmtLocalTime(c.run_at),
          tag: `${c.brain_used} • ${c.orders_executed} ordre(s)`,
        }))}
      />
    </div>
  );
}
