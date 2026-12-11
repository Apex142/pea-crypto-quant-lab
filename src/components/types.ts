export interface HorizonCalibrationPayload {
  horizonDays: number;
  effectiveSamples: number;
  coverage80: number;
  coverage50: number;
  empQuantiles: { p10: number; p25: number; p50: number; p75: number; p90: number };
  meanPinballLoss: number;
  meanWis: number;
  shapeErrorFrozen: boolean;
  shapeErrorNote: string | null;
  recommendedVolScale: number;
  verdict: string;
}

export interface ShadowArenaPayload {
  ticker: string;
  eventDefinition: string;
  effectiveSamples: number;
  climatologyRate: number;
  brierClimatology: number;
  brierMechanical: number;
  brierMlLogistic: number;
  bssMechanical: number;
  bssMlLogistic: number;
  latestProbClimatology: number;
  latestProbMechanical: number;
  latestProbMlLogistic: number;
  mlFeatureWeights: { sma200Ratio: number; rv20: number; ret20d: number; dd60d: number };
  verdict: string;
}

export interface IntraMonthPayload {
  ticker: string;
  currentPrice: number;
  drawdownFrom52wHighPct: number;
  rsi2: number;
  ema10: number;
  ema20: number;
  bbUpper20: number;
  atr14: number;
  ewmaVolAnnualized: number;
  deadlineIso: string;
  sessionsRemainingInMonth: number;
  signal: "BUY_NOW" | "WAIT_INTRA_MONTH" | "DEADLINE_FORCED";
  headline: string;
  explanation: string;
  limitAnalysis: {
    targetLimitPrice: number;
    discountPct: number;
    hitProbability: number;
    avgGainIfHitPct: number;
    avgExtraCostIfMissedPct: number;
    expectedNetEdgePct: number;
  };
  ablationVsDay1: {
    monthsTested: number;
    day1FinalEur: number;
    timedFinalEur: number;
    avgBpsEdge: number;
    medianBpsEdge: number;
    winRate: number;
    worstRegretPct: number;
    beatsDay1Net: boolean;
  };
  fanChart: Array<{
    date: string;
    historical: number | null;
    p10: number | null;
    p25: number | null;
    p50: number | null;
    p75: number | null;
    p90: number | null;
  }>;
}

export interface AppState {
  config: Record<string, string | boolean | undefined>;
  tierConfig: {
    tier: "A" | "B" | "C";
    wpeaWeight: number;
    cl2Weight: number;
    grossExposureGreen: number;
    grossExposureRed: number;
  };
  schedule?: {
    todayStatus: string;
    isTodayFullCommonSession: boolean;
    nextSync: { title: string; dateLabel: string; isoDate: string; timeWindow: string; reason: string; badge: string };
    nextBuyWindow: { title: string; dateLabel: string; isoDate: string; timeWindow: string; reason: string; badge: string };
    nextMilestone: { title: string; dateLabel: string; isoDate: string; timeWindow: string; reason: string; badge: string };
  };
  intraMonth?: {
    wpea: IntraMonthPayload | null;
    cl2: IntraMonthPayload | null;
  };
  radar?: {
    canaries: Array<{
      id: string;
      label: string;
      pair: string;
      value: number | null;
      change20dPct: number | null;
      status: "SAIN" | "NEUTRE" | "TENDU" | "INDISPONIBLE";
      explanation: string;
    }>;
    momentumRanking: Array<{
      ticker: string;
      name: string;
      isin: string;
      lastClose: number | null;
      ret1m: number | null;
      ret3m: number | null;
      ret6m: number | null;
      ret12m: number | null;
      drawdown52w: number | null;
      compositeScore: number | null;
    }>;
    tensionIndex: {
      score0To100: number | null;
      label: string;
      components: Array<{ name: string; weight: number; rawValue: string; contribution: number }>;
      disclaimer: string;
    };
    crashScenarios: Array<{
      capitalLabel: string;
      capitalEur: number;
      shock20: { lossEur: number; remainingEur: number };
      shock35: { lossEur: number; remainingEur: number };
      shock50: { lossEur: number; remainingEur: number };
    }>;
    dailyBanner: {
      tone: "GREEN" | "AMBER" | "RED";
      actionBadge: string;
      oneSentence: string;
      subNote: string;
      whyNotTodayTitle: string;
      whyNotTodayReasons: string[];
      whyTargetDayTitle: string;
      whyTargetDayReasons: string[];
    };
  };
  calibration?: {
    walkForward5d: HorizonCalibrationPayload;
    walkForward20d: HorizonCalibrationPayload;
    arenaWorld: ShadowArenaPayload | null;
    arenaCl2: ShadowArenaPayload | null;
    liveProspective: {
      totalSnapshots: number;
      evaluatedCount: number;
      coverage80Live: number | null;
      meanWisLive: number | null;
      brierMechLive: number | null;
      brierMlLive: number | null;
      brierCodexLive: number | null;
    };
  };
  projection: {
    cashCoreSettledMicro: number;
    cashTacticalSettledMicro: number;
    cashReservedMicro: number;
    buyingPowerUnsettledMicro: number;
    totalDepositsMicro: number;
    totalFeesMicro: number;
    realizedPnlMicro: number;
    positions: Array<{
      accountCode: string;
      isin: string;
      ticker: string;
      pocket: "CORE" | "TACTICAL" | "LEGACY";
      qty: number;
      bookValueMicro: number;
    }>;
    invariantBalanced: boolean;
    totalDebitsMicro: number;
    totalCreditsMicro: number;
  };
  market: {
    latestPrices: Record<string, { date: string; close: number } | null>;
    wpeaPrice: number;
    cl2Price: number;
    regime: {
      regime: "GREEN" | "RED";
      sma200: number | null;
      ratio: number | null;
      rv20Annualized: number | null;
      rv20Triggered: boolean;
      reason: string;
    };
    signalSeries: Array<{ date: string; close: number }>;
    wpeaSeries: Array<{ date: string; close: number }>;
    cl2Series: Array<{ date: string; close: number }>;
  };
  proposedOrders: Array<{
    id: number;
    decision_cycle_id: number;
    cycle_key: string;
    verdict_label: string;
    decision_date: string;
    action: "BUY" | "SELL";
    isin: string;
    ticker: string;
    pocket: "CORE" | "TACTICAL" | "LEGACY";
    proposed_qty: number;
    filled_qty: number;
    limit_price_micro: number;
    estimated_fee_micro: number;
    status: string;
    is_mandatory_risk_exit: number;
    execution_window: string;
    rationale: string;
    skip_reason: string | null;
  }>;
  recentExecutions: Array<{
    id: number;
    proposed_order_id: number;
    action: string;
    ticker: string;
    isin: string;
    pocket: string;
    trade_date: string;
    settlement_date: string;
    actual_qty: number;
    actual_unit_price_micro: number;
    actual_fee_micro: number;
    slippage_bps: number;
    adherence_status: string;
    emotional_tag: string;
    note: string | null;
  }>;
  ledgerEntries: Array<{
    id: number;
    client_request_id: string;
    entry_type: string;
    trade_date: string;
    settlement_date: string;
    description: string;
    total_micro: number;
    created_at: string;
  }>;
  datedLots: Array<{
    id: number;
    created_month: string;
    initial_micro: number;
    remaining_micro: number;
    months_elapsed: number;
    status: string;
  }>;
  circuitBreakers: Array<{
    id: number;
    trigger_type: string;
    severity: string;
    description: string;
    triggered_at: string;
    cooldown_until: string | null;
    resolved: number;
  }>;
  emotionalCheckins: Array<{
    id: number;
    week_key: string;
    fear_score: number;
    euphoria_score: number;
    impulse_score: number;
    reflection_recommended: number;
    note: string | null;
  }>;
  news: Array<{
    id: number;
    url: string;
    title: string;
    source: string;
    source_tier: string;
    published_at: string;
    summary: string;
    classification: string;
    hypothesis_json: string | null;
  }>;
  macroSeries: Array<{
    series_id: string;
    obs_date: string;
    vintage_date: string;
    value: number;
    source: string;
  }>;
  macroEvents: Array<{
    id: number;
    event_type: string;
    event_timestamp_utc: string;
    source_url: string;
    title: string;
  }>;
  latestCommittee: {
    id: number;
    model_name: string;
    prompt_sha256: string;
    shadow_score: number;
    shadow_decision: string;
    advisory_summary: string;
    created_at: string;
    parsedOutput: {
      news_triage: Array<{
        title: string;
        classification: string;
        confidence: string;
        hypothesis: string;
        contradicting_factor: string;
      }>;
      risk_audit: {
        data_integrity_ok: boolean;
        block_risk_increase: boolean;
        warnings: string[];
      };
      behavioral_briefing: {
        emotional_alert_level: string;
        anti_fomo_or_panic_note: string;
        double_confirmation_required: boolean;
      };
      shadow_overlay: {
        shadow_score: number;
        shadow_decision: string;
        conviction_0_100: number;
        prob_drop_3pct_10d?: number;
        rationale: string;
        invalidation_criteria: string;
      };
      advisory_summary: string;
      beginner_daily_briefing?: {
        why_not_today_title: string;
        why_not_today_points: string[];
        why_target_day_title: string;
        why_target_day_points: string[];
        market_lesson_of_the_day: string;
      };
      page_guides?: {
        cockpit: string;
        ledger: string;
        charts: string;
        news: string;
        backtest: string;
        studio: string;
      };
    } | null;
  } | null;
  latestBacktest: {
    id: number;
    manifest_hash: string;
    gate_passed: number;
    rv20_promoted: number;
    created_at: string;
    report: {
      periodStart: string;
      periodEnd: string;
      totalDays: number;
      sourceNote?: string;
      gatePassed: boolean;
      rv20Promoted: boolean;
      gateChecks: Array<{ label: string; passed: boolean; detail: string }>;
      rv20Checks: Array<{ label: string; passed: boolean; detail: string }>;
      portfolios: Record<
        string,
        {
          name: string;
          finalCapitalEur: number;
          totalDepositedEur: number;
          cagr: number;
          maxDrawdown: number;
          calmar: number;
          sortino: number;
          totalFeesEur: number;
          tradesCount: number;
          avgGrossExposure: number;
          equityCurve: Array<{ date: string; valueEur: number; drawdown: number }>;
        }
      >;
      profileSummaries: Array<{
        profileName: string;
        wpeaFinalEur: number;
        v6FinalEur: number;
        v6MaxDrawdown: number;
        v6Calmar: number;
      }>;
      sensitivityGrid: {
        totalVariants: number;
        passingCalmarCount: number;
        drawdownViolations: number;
        doubleCostBeatWpea: boolean;
      };
    } | null;
  } | null;
  markdownFiles: Array<{ path: string; content: string }>;
}
