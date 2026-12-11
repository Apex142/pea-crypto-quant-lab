import { computeBoursoBankFeeMicro, eurToMicro } from "../money";
import { GLIDEPATH_TIERS, GlidepathTier, RegimeState, resolveIrreversibleTier } from "./v6-engine";

export interface DailyBar {
  date: string; // YYYY-MM-DD
  wpeaClose: number;
  cl2Close: number;
  lqqClose: number;
  signalClose: number; // MSCI USA Net Return EUR (or reconciled proxy)
  estrAnnualRate: number; // e.g. 0.025
}

export interface StrategyMetrics {
  name: string;
  finalCapitalEur: number;
  totalDepositedEur: number;
  cagr: number;
  maxDrawdown: number; // negative e.g. -0.34
  calmar: number;
  sortino: number;
  totalFeesEur: number;
  tradesCount: number;
  avgGrossExposure: number;
  equityCurve: Array<{ date: string; valueEur: number; drawdown: number }>;
}

export interface Phase0BacktestReport {
  periodStart: string;
  periodEnd: string;
  totalDays: number;
  gatePassed: boolean;
  rv20Promoted: boolean;
  gateChecks: Array<{ label: string; passed: boolean; detail: string }>;
  rv20Checks: Array<{ label: string; passed: boolean; detail: string }>;
  portfolios: {
    wpea1x: StrategyMetrics;
    staticGlidepath: StrategyMetrics;
    smaRedDefensive: StrategyMetrics;
    smaRedWpea100: StrategyMetrics;
    smaPlusRv20: StrategyMetrics;
    lqqShadow: StrategyMetrics;
  };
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
}

export type DepositScheduleFn = (monthIndex: number) => number;

interface SimOptions {
  name: string;
  mode: "WPEA_1X" | "STATIC_GLIDEPATH" | "SMA_RED_DEFENSIVE" | "SMA_RED_WPEA100" | "SMA_PLUS_RV20" | "LQQ_SHADOW";
  smaWindow?: number;
  offThreshold?: number;
  onThreshold?: number;
  confirmDays?: number;
  feeMultiplier?: number;
  depositFn: DepositScheduleFn;
  initialCapitalEur?: number;
}

/**
 * Strictly causal backtest engine:
 * - Signal computed after close J
 * - Order executed at close J+1 with conservative half-spread + BoursoBank PEA fees
 * - Zero double-counting of ETF TER on real NAV series
 */
export function simulatePortfolio(bars: DailyBar[], opts: SimOptions): StrategyMetrics {
  const smaWindow = opts.smaWindow ?? 200;
  const offTh = opts.offThreshold ?? 0.98;
  const onTh = opts.onThreshold ?? 1.01;
  const confirmDays = opts.confirmDays ?? 3;
  const feeMult = opts.feeMultiplier ?? 1;
  const minOrderEur = 200;

  let cashEur = opts.initialCapitalEur ?? 646;
  let totalDepositedEur = cashEur;
  let wpeaShares = 0;
  let levShares = 0;
  let totalFeesEur = 0;
  let tradesCount = 0;

  let currentTier: GlidepathTier = "A";
  let consecutiveMonthsAbove10k = 0;
  let consecutiveMonthsAbove30k = 0;

  let regime: RegimeState = "GREEN";
  let belowCount = 0;
  let aboveCount = 0;

  let rvHighState = false;
  let rvHighCount = 0;
  let rvLowCount = 0;

  let pendingSwitchToRed = false;
  let pendingSwitchToGreen = false;
  let pendingRvDeleverage = false;

  let lastMonth = "";
  let monthIdx = 0;
  let lastQuarter = "";
  let peakEquity = cashEur;
  let maxDrawdown = 0;
  let exposureSum = 0;
  let exposureDays = 0;

  const monthlyReturns: number[] = [];
  let prevMonthEndEquity = cashEur;
  const equityCurve: Array<{ date: string; valueEur: number; drawdown: number }> = [];

  // Rolling log returns for RV20
  const logRets: number[] = [];

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const levPrice = opts.mode === "LQQ_SHADOW" ? bar.lqqClose : bar.cl2Close;

    if (i > 0) {
      logRets.push(Math.log(bar.signalClose / bars[i - 1].signalClose));
    }

    // Accrue modest cash yield only if > 1500 EUR & net rate >= 1.5% (AXA PEA Régularité rule)
    if (cashEur >= 1500 && bar.estrAnnualRate - 0.005 >= 0.015) {
      cashEur *= 1 + (bar.estrAnnualRate - 0.005) / 365;
    }

    const computeEquity = () => cashEur + wpeaShares * bar.wpeaClose + levShares * levPrice;

    // 1. Execute causal J+1 pending regime transitions first
    const halfSpreadWpea = 0.001 * feeMult;
    const halfSpreadLev = 0.0015 * feeMult;

    if (pendingSwitchToRed || pendingRvDeleverage) {
      if (levShares > 0) {
        const execPrice = levPrice * (1 - halfSpreadLev);
        const gross = levShares * execPrice;
        const fee = (computeBoursoBankFeeMicro(eurToMicro(gross)) / 1e6) * feeMult;
        cashEur += gross - fee;
        totalFeesEur += fee;
        levShares = 0;
        tradesCount++;

        if (opts.mode === "SMA_RED_WPEA100" || pendingRvDeleverage) {
          const buyPrice = bar.wpeaClose * (1 + halfSpreadWpea);
          const qty = Math.floor((cashEur * 0.994) / buyPrice);
          if (qty >= 1 && qty * buyPrice >= minOrderEur) {
            const cost = qty * buyPrice;
            const buyFee = (computeBoursoBankFeeMicro(eurToMicro(cost)) / 1e6) * feeMult;
            if (cost + buyFee <= cashEur) {
              wpeaShares += qty;
              cashEur -= cost + buyFee;
              totalFeesEur += buyFee;
              tradesCount++;
            }
          }
        }
      }
      pendingSwitchToRed = false;
      pendingRvDeleverage = false;
    } else if (pendingSwitchToGreen && opts.mode !== "WPEA_1X") {
      const eq = computeEquity();
      const tierCfg = GLIDEPATH_TIERS[currentTier];
      const targetLevVal = eq * tierCfg.cl2Weight;
      const currentLevVal = levShares * levPrice;
      const needed = targetLevVal - currentLevVal;
      if (needed >= minOrderEur && cashEur >= minOrderEur) {
        const budget = Math.min(needed, cashEur);
        const buyPrice = levPrice * (1 + halfSpreadLev);
        const qty = Math.floor((budget * 0.994) / buyPrice);
        if (qty >= 1 && qty * buyPrice >= minOrderEur) {
          const cost = qty * buyPrice;
          const fee = (computeBoursoBankFeeMicro(eurToMicro(cost)) / 1e6) * feeMult;
          if (cost + fee <= cashEur) {
            levShares += qty;
            cashEur -= cost + fee;
            totalFeesEur += fee;
            tradesCount++;
          }
        }
      }
      pendingSwitchToGreen = false;
    }

    // 2. Monthly deposit & allocation
    const ym = bar.date.slice(0, 7);
    if (ym !== lastMonth) {
      if (lastMonth !== "") {
        const eqBeforeDep = computeEquity();
        if (prevMonthEndEquity > 0) {
          monthlyReturns.push((eqBeforeDep - prevMonthEndEquity) / prevMonthEndEquity);
        }
        if (eqBeforeDep >= 10_000) consecutiveMonthsAbove10k++;
        else consecutiveMonthsAbove10k = 0;
        if (eqBeforeDep >= 30_000) consecutiveMonthsAbove30k++;
        else consecutiveMonthsAbove30k = 0;

        currentTier = resolveIrreversibleTier({
          currentTier,
          cumulativeDepositsEur: totalDepositedEur,
          consecutiveMonthEndsAbove10k: consecutiveMonthsAbove10k,
          consecutiveMonthEndsAbove30k: consecutiveMonthsAbove30k,
        });

        const dep = opts.depositFn(monthIdx);
        if (dep > 0) {
          cashEur += dep;
          totalDepositedEur += dep;
        }
        prevMonthEndEquity = computeEquity();
        monthIdx++;
      }
      lastMonth = ym;

      // Deploy available cash according to mode & regime
      const eq = computeEquity();
      const tierCfg = GLIDEPATH_TIERS[currentTier];
      const useLeverageNow =
        opts.mode === "STATIC_GLIDEPATH" ||
        opts.mode === "LQQ_SHADOW" ||
        ((opts.mode === "SMA_RED_DEFENSIVE" || opts.mode === "SMA_RED_WPEA100") && regime === "GREEN") ||
        (opts.mode === "SMA_PLUS_RV20" && regime === "GREEN" && !rvHighState);

      if (opts.mode === "WPEA_1X" || (!useLeverageNow && opts.mode !== "SMA_RED_DEFENSIVE")) {
        if (cashEur >= minOrderEur) {
          const buyPrice = bar.wpeaClose * (1 + halfSpreadWpea);
          const qty = Math.floor((cashEur * 0.994) / buyPrice);
          if (qty >= 1 && qty * buyPrice >= minOrderEur) {
            const cost = qty * buyPrice;
            const fee = (computeBoursoBankFeeMicro(eurToMicro(cost)) / 1e6) * feeMult;
            if (cost + fee <= cashEur) {
              wpeaShares += qty;
              cashEur -= cost + fee;
              totalFeesEur += fee;
              tradesCount++;
            }
          }
        }
      } else if (useLeverageNow) {
        // Lexicographic buy toward most underweight pocket
        if (cashEur >= minOrderEur) {
          const wpeaDef = eq * tierCfg.wpeaWeight - wpeaShares * bar.wpeaClose;
          const levDef = eq * tierCfg.cl2Weight - levShares * levPrice;
          if (levDef > wpeaDef) {
            const buyPrice = levPrice * (1 + halfSpreadLev);
            const qty = Math.floor((cashEur * 0.994) / buyPrice);
            if (qty >= 1 && qty * buyPrice >= minOrderEur) {
              const cost = qty * buyPrice;
              const fee = (computeBoursoBankFeeMicro(eurToMicro(cost)) / 1e6) * feeMult;
              if (cost + fee <= cashEur) {
                levShares += qty;
                cashEur -= cost + fee;
                totalFeesEur += fee;
                tradesCount++;
              }
            }
          } else {
            const buyPrice = bar.wpeaClose * (1 + halfSpreadWpea);
            const qty = Math.floor((cashEur * 0.994) / buyPrice);
            if (qty >= 1 && qty * buyPrice >= minOrderEur) {
              const cost = qty * buyPrice;
              const fee = (computeBoursoBankFeeMicro(eurToMicro(cost)) / 1e6) * feeMult;
              if (cost + fee <= cashEur) {
                wpeaShares += qty;
                cashEur -= cost + fee;
                totalFeesEur += fee;
                tradesCount++;
              }
            }
          }
        }
      } else if (opts.mode === "SMA_RED_DEFENSIVE") {
        // In RED Defensive, invest Core slice into WPEA if >= 200 EUR, keep tactical cash waiting
        const targetCoreVal = eq * tierCfg.wpeaWeight;
        const coreDef = Math.max(0, targetCoreVal - wpeaShares * bar.wpeaClose);
        const budget = Math.min(coreDef, cashEur);
        if (budget >= minOrderEur) {
          const buyPrice = bar.wpeaClose * (1 + halfSpreadWpea);
          const qty = Math.floor((budget * 0.994) / buyPrice);
          if (qty >= 1 && qty * buyPrice >= minOrderEur) {
            const cost = qty * buyPrice;
            const fee = (computeBoursoBankFeeMicro(eurToMicro(cost)) / 1e6) * feeMult;
            if (cost + fee <= cashEur) {
              wpeaShares += qty;
              cashEur -= cost + fee;
              totalFeesEur += fee;
              tradesCount++;
            }
          }
        }
      }
    }

    // 3. Quarterly rebalance if leveraged drift >= 5 percentage points in GREEN
    const qtr = `${bar.date.slice(0, 4)}-Q${Math.floor((Number(bar.date.slice(5, 7)) - 1) / 3) + 1}`;
    if (qtr !== lastQuarter) {
      lastQuarter = qtr;
      const eq = computeEquity();
      const tierCfg = GLIDEPATH_TIERS[currentTier];
      if (eq > 0 && levShares > 0 && (regime === "GREEN" || opts.mode === "STATIC_GLIDEPATH" || opts.mode === "LQQ_SHADOW")) {
        const curLevWeight = (levShares * levPrice) / eq;
        if (curLevWeight - tierCfg.cl2Weight >= 0.05) {
          const excessEur = (curLevWeight - tierCfg.cl2Weight) * eq;
          const sellQty = Math.floor(excessEur / levPrice);
          if (sellQty >= 1) {
            const execPrice = levPrice * (1 - halfSpreadLev);
            const gross = sellQty * execPrice;
            const fee = (computeBoursoBankFeeMicro(eurToMicro(gross)) / 1e6) * feeMult;
            levShares -= sellQty;
            cashEur += gross - fee;
            totalFeesEur += fee;
            tradesCount++;
          }
        }
      }
    }

    // 4. End-of-day J signal computation (causes execution at J+1!)
    if (i >= smaWindow - 1) {
      let sum = 0;
      for (let k = i - smaWindow + 1; k <= i; k++) sum += bars[k].signalClose;
      const sma = sum / smaWindow;
      const ratio = bar.signalClose / sma;

      if (ratio <= offTh) {
        belowCount++;
        aboveCount = 0;
      } else if (ratio >= onTh) {
        aboveCount++;
        belowCount = 0;
      } else {
        belowCount = 0;
        aboveCount = 0;
      }

      if (regime === "GREEN" && belowCount >= confirmDays) {
        regime = "RED";
        if (opts.mode === "SMA_RED_DEFENSIVE" || opts.mode === "SMA_RED_WPEA100" || opts.mode === "SMA_PLUS_RV20") {
          pendingSwitchToRed = true;
        }
      } else if (regime === "RED" && aboveCount >= confirmDays) {
        regime = "GREEN";
        if (opts.mode === "SMA_RED_DEFENSIVE" || opts.mode === "SMA_RED_WPEA100" || opts.mode === "SMA_PLUS_RV20") {
          pendingSwitchToGreen = true;
        }
      }
    }

    if (opts.mode === "SMA_PLUS_RV20" && logRets.length >= 20) {
      const slice = logRets.slice(-20);
      const mean = slice.reduce((a, b) => a + b, 0) / 20;
      const variance = slice.reduce((acc, r) => acc + Math.pow(r - mean, 2), 0) / 19;
      const rv20 = Math.sqrt(252 * variance);

      if (rv20 >= 0.3) {
        rvHighCount++;
        rvLowCount = 0;
      } else if (rv20 <= 0.2) {
        rvLowCount++;
        rvHighCount = 0;
      } else {
        rvHighCount = 0;
        rvLowCount = 0;
      }

      if (!rvHighState && rvHighCount >= 2) {
        rvHighState = true;
        pendingRvDeleverage = true;
      } else if (rvHighState && rvLowCount >= 5) {
        rvHighState = false;
        if (regime === "GREEN") pendingSwitchToGreen = true;
      }
    }

    // 5. Track equity, drawdown, exposure
    const eq = computeEquity();
    if (eq > peakEquity) peakEquity = eq;
    const dd = peakEquity > 0 ? (eq - peakEquity) / peakEquity : 0;
    if (dd < maxDrawdown) maxDrawdown = dd;

    if (eq > 0) {
      const grossExp = (wpeaShares * bar.wpeaClose + 2 * levShares * levPrice) / eq;
      exposureSum += grossExp;
      exposureDays++;
    }

    if (i % 5 === 0 || i === bars.length - 1) {
      equityCurve.push({
        date: bar.date,
        valueEur: Number(eq.toFixed(2)),
        drawdown: Number((dd * 100).toFixed(2)),
      });
    }
  }

  const finalCapitalEur =
    cashEur + wpeaShares * bars[bars.length - 1].wpeaClose + levShares * (opts.mode === "LQQ_SHADOW" ? bars[bars.length - 1].lqqClose : bars[bars.length - 1].cl2Close);
  const years = Math.max(0.5, bars.length / 252);
  // Time-weighted CAGR approximation from monthly returns
  const compounded = monthlyReturns.reduce((acc, r) => acc * (1 + r), 1);
  const cagr = monthlyReturns.length > 0 ? Math.pow(Math.max(0.01, compounded), 12 / monthlyReturns.length) - 1 : 0;
  const calmar = maxDrawdown < 0 ? cagr / Math.abs(maxDrawdown) : 0;

  const downsideRets = monthlyReturns.filter((r) => r < 0);
  const downsideDev =
    downsideRets.length > 0
      ? Math.sqrt(downsideRets.reduce((acc, r) => acc + r * r, 0) / monthlyReturns.length) * Math.sqrt(12)
      : 0.0001;
  const sortino = cagr / Math.max(0.0001, downsideDev);

  return {
    name: opts.name,
    finalCapitalEur: Number(finalCapitalEur.toFixed(2)),
    totalDepositedEur: Number(totalDepositedEur.toFixed(2)),
    cagr,
    maxDrawdown,
    calmar,
    sortino,
    totalFeesEur: Number(totalFeesEur.toFixed(2)),
    tradesCount,
    avgGrossExposure: exposureDays > 0 ? exposureSum / exposureDays : 1,
    equityCurve,
  };
}

/**
 * Full Phase 0 Gate evaluator across 6 portfolios, 3 deposit profiles, and 27-variant sensitivity grid.
 */
export function runPhase0Backtest(bars: DailyBar[]): Phase0BacktestReport {
  const variableSeq = [0, 150, 350, 500];
  const profiles: Array<{ name: string; fn: DepositScheduleFn }> = [
    { name: "Régulier bas (200 €/mois)", fn: () => 200 },
    { name: "Variable réaliste (0/150/350/500 €)", fn: (m) => variableSeq[m % variableSeq.length] },
    { name: "Croissant (250 → 500 → 1 000 €)", fn: (m) => (m < 24 ? 250 : m < 60 ? 500 : 1000) },
  ];

  // Primary evaluation on realistic variable profile
  const mainDep = profiles[1].fn;
  const wpea1x = simulatePortfolio(bars, { name: "WPEA 1,00x (DCA)", mode: "WPEA_1X", depositFn: mainDep });
  const staticGlidepath = simulatePortfolio(bars, { name: "Levier Statique Glidepath", mode: "STATIC_GLIDEPATH", depositFn: mainDep });
  const smaRedDefensive = simulatePortfolio(bars, { name: "V6.2 Glidepath + SMA (Rouge Défensif)", mode: "SMA_RED_DEFENSIVE", depositFn: mainDep });
  const smaRedWpea100 = simulatePortfolio(bars, { name: "Ablation SMA (Rouge 100 % WPEA)", mode: "SMA_RED_WPEA100", depositFn: mainDep });
  const smaPlusRv20 = simulatePortfolio(bars, { name: "Ablation SMA + RV20", mode: "SMA_PLUS_RV20", depositFn: mainDep });
  const lqqShadow = simulatePortfolio(bars, { name: "LQQ Shadow (Interdit en réel)", mode: "LQQ_SHADOW", depositFn: mainDep });

  // Multi-profile summaries
  const profileSummaries = profiles.map((p) => {
    const w = simulatePortfolio(bars, { name: "WPEA", mode: "WPEA_1X", depositFn: p.fn });
    const v = simulatePortfolio(bars, { name: "V6.2", mode: "SMA_RED_DEFENSIVE", depositFn: p.fn });
    return {
      profileName: p.name,
      wpeaFinalEur: w.finalCapitalEur,
      v6FinalEur: v.finalCapitalEur,
      v6MaxDrawdown: v.maxDrawdown,
      v6Calmar: v.calmar,
    };
  });

  // 27-variant Cartesian sensitivity grid (SMA 175/200/225 x buffer 1%/2%/3% x confirm 2/3/5)
  const smas = [175, 200, 225];
  const buffers = [0.01, 0.02, 0.03];
  const confirms = [2, 3, 5];
  let passingCalmarCount = 0;
  let drawdownViolations = 0;

  for (const s of smas) {
    for (const b of buffers) {
      for (const c of confirms) {
        const res = simulatePortfolio(bars, {
          name: `Grid_${s}_${b}_${c}`,
          mode: "SMA_RED_DEFENSIVE",
          smaWindow: s,
          offThreshold: 1 - b,
          onThreshold: 1 + b / 2,
          confirmDays: c,
          depositFn: mainDep,
        });
        if (res.calmar >= staticGlidepath.calmar) passingCalmarCount++;
        if (res.maxDrawdown < -0.55) drawdownViolations++;
      }
    }
  }

  const doubleCost = simulatePortfolio(bars, {
    name: "V6.2 Coûts ×2",
    mode: "SMA_RED_DEFENSIVE",
    feeMultiplier: 2,
    depositFn: mainDep,
  });
  const wpeaDoubleCost = simulatePortfolio(bars, {
    name: "WPEA Coûts ×2",
    mode: "WPEA_1X",
    feeMultiplier: 2,
    depositFn: mainDep,
  });

  const relDdImprovement =
    staticGlidepath.maxDrawdown < 0
      ? (Math.abs(staticGlidepath.maxDrawdown) - Math.abs(smaRedDefensive.maxDrawdown)) /
        Math.abs(staticGlidepath.maxDrawdown)
      : 0;

  const gateChecks = [
    {
      label: "CAGR V6.2 > WPEA 1,00x",
      passed: smaRedDefensive.cagr > wpea1x.cagr,
      detail: `${(smaRedDefensive.cagr * 100).toFixed(2)} % vs ${(wpea1x.cagr * 100).toFixed(2)} %`,
    },
    {
      label: "Calmar V6.2 ≥ Calmar WPEA",
      passed: smaRedDefensive.calmar >= wpea1x.calmar,
      detail: `${smaRedDefensive.calmar.toFixed(2)} vs ${wpea1x.calmar.toFixed(2)}`,
    },
    {
      label: "Max Drawdown ≥ 15 % plus bas (relatif) que Levier Statique",
      passed: relDdImprovement >= 0.15,
      detail: `${(smaRedDefensive.maxDrawdown * 100).toFixed(1)} % vs ${(staticGlidepath.maxDrawdown * 100).toFixed(1)} % (réduction ${(relDdImprovement * 100).toFixed(1)} %)`,
    },
    {
      label: "Drawdown historique jamais < -55 % (27/27 variantes)",
      passed: smaRedDefensive.maxDrawdown >= -0.55 && drawdownViolations === 0,
      detail: `Max DD ${(smaRedDefensive.maxDrawdown * 100).toFixed(1)} %, violations grille : ${drawdownViolations}/27`,
    },
    {
      label: "Plateau robustesse ≥ 80 % (≥ 22/27 variantes Calmar ≥ Statique)",
      passed: passingCalmarCount >= 22,
      detail: `${passingCalmarCount}/27 variantes valides`,
    },
    {
      label: "Résistance aux coûts stressés ×2 (V6.2 ×2 > WPEA ×2)",
      passed: doubleCost.finalCapitalEur > wpeaDoubleCost.finalCapitalEur,
      detail: `${doubleCost.finalCapitalEur.toFixed(0)} € vs ${wpeaDoubleCost.finalCapitalEur.toFixed(0)} € (réf. WPEA ×1 : ${wpea1x.finalCapitalEur.toFixed(0)} €)`,
    },
  ];

  const rv20Checks = [
    {
      label: "Calmar RV20 ≥ +10 % vs SMA seul",
      passed: smaPlusRv20.calmar >= smaRedDefensive.calmar * 1.1,
      detail: `${smaPlusRv20.calmar.toFixed(2)} vs ${smaRedDefensive.calmar.toFixed(2)}`,
    },
    {
      label: "Sortino RV20 ≥ +5 % vs SMA seul",
      passed: smaPlusRv20.sortino >= smaRedDefensive.sortino * 1.05,
      detail: `${smaPlusRv20.sortino.toFixed(2)} vs ${smaRedDefensive.sortino.toFixed(2)}`,
    },
    {
      label: "Max Drawdown réduit d'au moins 5 pts vs SMA seul",
      passed: Math.abs(smaRedDefensive.maxDrawdown) - Math.abs(smaPlusRv20.maxDrawdown) >= 0.05,
      detail: `${(smaPlusRv20.maxDrawdown * 100).toFixed(1)} % vs ${(smaRedDefensive.maxDrawdown * 100).toFixed(1)} %`,
    },
    {
      label: "CAGR sacrifié < 1 pt/an vs SMA seul",
      passed: smaRedDefensive.cagr - smaPlusRv20.cagr < 0.01,
      detail: `${(smaPlusRv20.cagr * 100).toFixed(2)} % vs ${(smaRedDefensive.cagr * 100).toFixed(2)} %`,
    },
  ];

  return {
    periodStart: bars[0]?.date ?? "",
    periodEnd: bars[bars.length - 1]?.date ?? "",
    totalDays: bars.length,
    gatePassed: gateChecks.every((c) => c.passed),
    rv20Promoted: rv20Checks.every((c) => c.passed),
    gateChecks,
    rv20Checks,
    portfolios: {
      wpea1x,
      staticGlidepath,
      smaRedDefensive,
      smaRedWpea100,
      smaPlusRv20,
      lqqShadow,
    },
    profileSummaries,
    sensitivityGrid: {
      totalVariants: 27,
      passingCalmarCount,
      drawdownViolations,
      doubleCostBeatWpea: doubleCost.finalCapitalEur > wpeaDoubleCost.finalCapitalEur,
    },
  };
}
