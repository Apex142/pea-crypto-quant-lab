import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import Database from "better-sqlite3";
import { openCryptoDatabase, atomicToFloat } from "@/lib/crypto/db/client";
import { CryptoBar } from "@/lib/crypto/providers/market";
import {
  computeCappedQuarterKelly,
  computeCryptoScienceSnapshot,
  computeHurstRS,
  computeShannonEntropy,
  createSeededRng,
  fitVolatilityAndJumpModel,
  runCryptoMonteCarlo,
  runKalmanFilter,
} from "@/lib/crypto/quant/science-engine";
import { runCryptoWalkForwardArena } from "@/lib/crypto/backtest/walk-forward";
import { runAlphaMaxPortfolioBacktest } from "@/lib/crypto/backtest/alpha-max-engine";
import {
  executePaperOrder,
  getPaperPortfolioProjection,
  resetPaperPortfolio,
} from "@/lib/crypto/execution/paper-engine";
import { enforceCryptoCommitteeRules } from "@/lib/crypto/ai/crypto-committee";
import { buildDeterministicQuantDecision, buildOptimizedAiDossier } from "@/lib/crypto/ai/autonomous-agent";
import {
  evaluateMaturedMlExperiences,
  recordMlExperience,
  trainOnlineMlModel,
} from "@/lib/crypto/quant/online-ml";

function generateSyntheticBars(count: number, seed = 1337, drift = 0.0008, vol = 0.03): CryptoBar[] {
  const rng = createSeededRng(seed);
  const bars: CryptoBar[] = [];
  let price = 50_000;
  const start = new Date("2024-01-01T00:00:00Z");
  for (let i = 0; i < count; i++) {
    const dt = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
    const u1 = Math.max(1e-9, rng());
    const u2 = rng();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const open = price;
    const close = Math.max(100, open * Math.exp(drift + vol * z));
    const high = Math.max(open, close) * (1 + Math.abs(z) * 0.01);
    const low = Math.min(open, close) * (1 - Math.abs(z) * 0.01);
    bars.push({
      openTime: dt,
      open,
      high,
      low,
      close,
      volume: 1000 + rng() * 500,
      source: "synthetic_test",
    });
    price = close;
  }
  return bars;
}

function collectTsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

describe("Verrou 1 — Physical Isolation & Anti-Contamination (Crypto vs PEA)", () => {
  it("forbids opening invest.db from openCryptoDatabase", () => {
    expect(() => openCryptoDatabase(path.join(process.cwd(), "data", "invest.db"))).toThrow(/VIOLATION D'ISOLATION/);
  });

  it("ensures zero imports from src/lib/db/* or invest.db inside src/lib/crypto and src/app/api/crypto", () => {
    const cryptoLibFiles = collectTsFiles(path.join(process.cwd(), "src", "lib", "crypto"));
    const cryptoApiFiles = collectTsFiles(path.join(process.cwd(), "src", "app", "api", "crypto"));
    const allFiles = [...cryptoLibFiles, ...cryptoApiFiles];
    expect(allFiles.length).toBeGreaterThan(5);

    for (const file of allFiles) {
      const content = fs.readFileSync(file, "utf8");
      expect(content).not.toMatch(/from\s+["']@\/lib\/db\//);
      expect(content).not.toMatch(/from\s+["']\.\.?\/.*db\/ledger/);
      expect(content).not.toMatch(/getDb\(\)/);
    }
  });
});

describe("Moteur Maths & Sciences 20/20", () => {
  it("computes Hurst R/S, Shannon entropy, Kalman filter, GARCH(1,1) constraints, and capped Quarter-Kelly", () => {
    const bars = generateSyntheticBars(600, 42, 0.001, 0.035);
    const snap = computeCryptoScienceSnapshot({
      assetKey: "coingecko:bitcoin:native:-",
      symbol: "BTC",
      bars,
    });

    expect(snap.sampleSize).toBe(599);
    expect(snap.hurst.quality).toBe("HIGH");
    expect(snap.hurst.value.hurst).toBeGreaterThanOrEqual(0.05);
    expect(snap.hurst.value.hurst).toBeLessThanOrEqual(0.95);
    expect(snap.hurst.value.ciLow).toBeLessThanOrEqual(snap.hurst.value.ciHigh);

    expect(snap.shannon.value.normalizedEntropy).toBeGreaterThanOrEqual(0);
    expect(snap.shannon.value.normalizedEntropy).toBeLessThanOrEqual(1);
    expect(snap.shannon.value.predictabilityIndex).toBeCloseTo(1 - snap.shannon.value.normalizedEntropy, 3);

    expect(snap.kalman.value.filteredPrice).toBeGreaterThan(0);
    expect(snap.kalman.value.series.length).toBe(180);

    // GARCH(1,1) stability constraints
    expect(snap.volatility.value.alpha).toBeGreaterThanOrEqual(0);
    expect(snap.volatility.value.beta).toBeGreaterThanOrEqual(0);
    expect(snap.volatility.value.persistence).toBeLessThan(0.995);
    expect(snap.volatility.value.studentTDf).toBeGreaterThanOrEqual(3);
    expect(snap.volatility.value.studentTDf).toBeLessThanOrEqual(30);

    // Quarter-Kelly hard cap <= 5% NAV
    expect(snap.kelly.value.appliedWeightPct).toBeLessThanOrEqual(5.0);
    expect(snap.kelly.value.maxRiskPerTradePct).toBe(1.0);
  });

  it("disables Quarter-Kelly when sample size < 120", () => {
    const shortRets = Array.from({ length: 80 }, () => 0.002);
    const k = computeCappedQuarterKelly(shortRets);
    expect(k.enabled).toBe(false);
    expect(k.appliedWeightPct).toBe(0);
  });

  it("distinguishes strong synthetic mean-reversion vs persistent trend with Hurst R/S", () => {
    const alternating = Array.from({ length: 400 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.02));
    const hMr = computeHurstRS(alternating, 7);
    expect(hMr.hurst).toBeLessThan(0.4);

    // Persistent fractional-like autocorrelated returns
    const rng = createSeededRng(99);
    const persistent: number[] = [0.01];
    for (let i = 1; i < 400; i++) {
      persistent.push(0.75 * persistent[i - 1] + (rng() - 0.5) * 0.01);
    }
    const hTrend = computeHurstRS(persistent, 7);
    expect(hTrend.hurst).toBeGreaterThan(0.6);

    const sh = computeShannonEntropy(alternating);
    expect(sh.predictabilityIndex).toBeGreaterThan(0.3);

    const kal = runKalmanFilter(generateSyntheticBars(80, 12));
    expect(kal.series.length).toBe(80);
    const vol = fitVolatilityAndJumpModel(persistent);
    expect(vol.garchAnnualized).toBeGreaterThan(0);
  });
});

describe("Reproductibilité & Causalité (Walk-Forward + Monte Carlo)", () => {
  it("produces bit-for-bit identical Monte Carlo & Walk-Forward outputs for identical seed and manifest", () => {
    const bars = generateSyntheticBars(300, 2026);
    const snap = computeCryptoScienceSnapshot({ assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", bars });

    const mc1 = runCryptoMonteCarlo({ snapshot: snap, horizonDays: 30, paths: 400, seed: 777 });
    const mc2 = runCryptoMonteCarlo({ snapshot: snap, horizonDays: 30, paths: 400, seed: 777 });
    expect(mc1).toEqual(mc2);
    expect(mc1.manifestHash).toBe(mc2.manifestHash);

    const a1 = runCryptoWalkForwardArena({ assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", bars });
    const a2 = runCryptoWalkForwardArena({ assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", bars });
    expect(a1).toEqual(a2);
    expect(a1.manifestHash).toBe(a2.manifestHash);
    expect(a1.strategies.length).toBe(5);
    // Multi-test Deflated Sharpe & 95% CI + OOS Holdout present
    for (const s of a1.strategies) {
      expect(s.sharpeCiLow).toBeLessThanOrEqual(s.sharpeCiHigh);
      expect(s.deflatedSharpeProbPct).toBeGreaterThanOrEqual(0);
      expect(s.deflatedSharpeProbPct).toBeLessThanOrEqual(100);
      expect(Number.isFinite(s.oosHoldoutSharpe365)).toBe(true);
    }

    // Mutating a single input bar MUST change both Monte Carlo and Arena manifest hashes
    const alteredBars = bars.map((b, i) => (i === 10 ? { ...b, close: b.close * 1.01 } : b));
    const snapAltered = computeCryptoScienceSnapshot({ assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", bars: alteredBars });
    const mcAltered = runCryptoMonteCarlo({ snapshot: snapAltered, horizonDays: 30, paths: 400, seed: 777 });
    const aAltered = runCryptoWalkForwardArena({ assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", bars: alteredBars });
    expect(mcAltered.manifestHash).not.toBe(mc1.manifestHash);
    expect(aAltered.manifestHash).not.toBe(a1.manifestHash);
  });

  it("enforces strict causality (mutating future bars after index k never alters equity curve up to k)", () => {
    const barsA = generateSyntheticBars(250, 555);
    const barsB = barsA.map((b, idx) =>
      idx > 180 ? { ...b, open: b.open * 3, high: b.high * 3, low: b.low * 3, close: b.close * 3 } : { ...b }
    );

    const resA = runCryptoWalkForwardArena({ assetKey: "coingecko:ethereum:native:-", symbol: "ETH", bars: barsA });
    const resB = runCryptoWalkForwardArena({ assetKey: "coingecko:ethereum:native:-", symbol: "ETH", bars: barsB });

    for (let s = 0; s < resA.strategies.length; s++) {
      const curveA = resA.strategies[s].equityCurve;
      const curveB = resB.strategies[s].equityCurve;
      // Compare all points strictly before the mutation point (180 - warmup)
      const checkUntil = Math.min(100, curveA.length);
      for (let i = 0; i < checkUntil; i++) {
        expect(curveA[i].valueUsd).toBe(curveB[i].valueUsd);
      }
    }
  });
});

describe("Paper Trading Double-Entry Ledger & Anti-Ruin Guards", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openCryptoDatabase(":memory:");
  });

  it("seeds 100 USD virtual capital by default with balanced double-entry invariant", () => {
    const proj = getPaperPortfolioProjection(db);
    expect(proj.invariantBalanced).toBe(true);
    expect(proj.cashUsd).toBe(100);
    expect(proj.totalEquityUsd).toBe(100);
    expect(proj.drawdownPauseActive).toBe(false);
  });

  it("enforces 5% max NAV per asset and 1% max risk/trade anti-ruin caps", () => {
    resetPaperPortfolio(db, 10_000);
    // > 5% NAV ($600 on $10,000) must be blocked
    expect(() =>
      executePaperOrder(db, {
        clientRequestId: "TOO_BIG_1",
        assetKey: "coingecko:bitcoin:native:-",
        symbol: "BTC",
        side: "BUY",
        orderType: "MARKET",
        notionalUsd: 600,
        currentPriceUsd: 90_000,
      })
    ).toThrow(/VERROU ANTI-RUINE/);

    // $500 buy with huge 30% SL = $150 risk (1.5% NAV > 1%) must be blocked
    expect(() =>
      executePaperOrder(db, {
        clientRequestId: "TOO_RISKY_SL_1",
        assetKey: "coingecko:bitcoin:native:-",
        symbol: "BTC",
        side: "BUY",
        orderType: "MARKET",
        notionalUsd: 500,
        currentPriceUsd: 90_000,
        stopLossUsd: 63_000,
      })
    ).toThrow(/VERROU RISQUE\/TRADE/);

    // $500 buy WITHOUT Stop-Loss implies >= 25% tail risk = $125 (1.25% NAV > 1%) -> blocked!
    expect(() =>
      executePaperOrder(db, {
        clientRequestId: "NO_SL_TOO_RISKY_1",
        assetKey: "coingecko:bitcoin:native:-",
        symbol: "BTC",
        side: "BUY",
        orderType: "MARKET",
        notionalUsd: 500,
        currentPriceUsd: 90_000,
      })
    ).toThrow(/VERROU RISQUE\/TRADE/);

    // Spot-only: selling with 0 position must be blocked
    expect(() =>
      executePaperOrder(db, {
        clientRequestId: "NO_SHORT_1",
        assetKey: "coingecko:bitcoin:native:-",
        symbol: "BTC",
        side: "SELL",
        orderType: "MARKET",
        notionalUsd: 100,
        currentPriceUsd: 90_000,
      })
    ).toThrow(/Spot-only/);
  });

  it("triggers -15% High-Water Mark drawdown pause and blocks new BUYs", () => {
    resetPaperPortfolio(db, 10_000);
    // Set HWM to 12,000 USD while current virtual equity is 10,000 USD (-16.67% from HWM)
    db.prepare(
      `INSERT INTO crypto_config (key, value, updated_at) VALUES ('paper_hwm_usd', '12000', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(new Date().toISOString());

    const proj = getPaperPortfolioProjection(db);
    expect(proj.drawdownPauseActive).toBe(true);
    expect(proj.drawdownFromInitialPct).toBeLessThanOrEqual(-15);

    expect(() =>
      executePaperOrder(db, {
        clientRequestId: "BLOCKED_BY_PAUSE_1",
        assetKey: "coingecko:bitcoin:native:-",
        symbol: "BTC",
        side: "BUY",
        orderType: "MARKET",
        notionalUsd: 100,
        currentPriceUsd: 80_000,
        stopLossUsd: 75_000,
      })
    ).toThrow(/PAUSE ANTI-RUINE ACTIVE/);
  });

  it("executes BUY + SELL with atomic BigInt precision, idempotency, and double-entry balance", () => {
    resetPaperPortfolio(db, 10_000);
    const buy = executePaperOrder(db, {
      clientRequestId: "BUY_BTC_1",
      assetKey: "coingecko:bitcoin:native:-",
      symbol: "BTC",
      side: "BUY",
      orderType: "MARKET",
      notionalUsd: 400,
      currentPriceUsd: 80_000,
      stopLossUsd: 72_000, // 10% SL on $400 = $40 = 0.4% NAV <= 1%
    });
    expect(buy.status).toBe("FILLED");

    // Idempotent replay does NOT double-buy
    const replay = executePaperOrder(db, {
      clientRequestId: "BUY_BTC_1",
      assetKey: "coingecko:bitcoin:native:-",
      symbol: "BTC",
      side: "BUY",
      orderType: "MARKET",
      notionalUsd: 400,
      currentPriceUsd: 80_000,
    });
    expect(replay.orderId).toBe(buy.orderId);

    const mid = getPaperPortfolioProjection(db);
    expect(mid.invariantBalanced).toBe(true);
    expect(mid.positions.length).toBe(1);
    expect(atomicToFloat(mid.positions[0].qtyAtomic)).toBeGreaterThan(0);

    // Sell entire position at higher price
    const sell = executePaperOrder(db, {
      clientRequestId: "SELL_BTC_1",
      assetKey: "coingecko:bitcoin:native:-",
      symbol: "BTC",
      side: "SELL",
      orderType: "MARKET",
      notionalUsd: 1000,
      currentPriceUsd: 88_000,
    });
    expect(sell.status).toBe("FILLED");

    const after = getPaperPortfolioProjection(db);
    expect(after.invariantBalanced).toBe(true);
    expect(after.positions.length).toBe(0);
    expect(after.realizedPnlUsd).toBeGreaterThan(30);

    resetPaperPortfolio(db, 25_000);
    const reset = getPaperPortfolioProjection(db);
    expect(reset.invariantBalanced).toBe(true);
    expect(reset.cashUsd).toBe(25_000);
  });
});

describe("Codex Crypto Committee Business Rules", () => {
  it("forces neutral zero shock on abstain and clamps shock magnitude <= 0.8", () => {
    const abstained = enforceCryptoCommitteeRules({
      regime_probabilities: { BULL_TREND: 2, MEAN_REVERT: 1, HIGH_VOL_CRASH: 1, ACCUMULATION: 0 },
      news_classification: [],
      shock: { direction: "POSITIVE", magnitude0To1: 0.99, confidence0To1: 0.9, ttlHours: 48 },
      risk_flags: [],
      beginner_explanation: ["A", "B"],
      abstain: true,
      advisory_summary: "test",
    });
    expect(abstained.shock.direction).toBe("NEUTRAL");
    expect(abstained.shock.magnitude0To1).toBe(0);
    const sum = Object.values(abstained.regime_probabilities).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 2);

    const clamped = enforceCryptoCommitteeRules({
      regime_probabilities: { BULL_TREND: 0.5, MEAN_REVERT: 0.2, HIGH_VOL_CRASH: 0.2, ACCUMULATION: 0.1 },
      news_classification: [],
      shock: { direction: "NEGATIVE", magnitude0To1: 1.0, confidence0To1: 0.8, ttlHours: 48 },
      risk_flags: [],
      beginner_explanation: ["A", "B"],
      abstain: false,
      advisory_summary: "test",
    });
    expect(clamped.shock.magnitude0To1).toBe(0.8);
  });
});

describe("Alpha-Max Multi-Crypto Convexity Engine", () => {
  it("runs reproducible 4-portfolio comparison, cost stress 1x/2x/3x, and block-bootstrap on 100 -> 8000", () => {
    const assets = [
      { assetKey: "coingecko:bitcoin:native:-", symbol: "BTC", name: "Bitcoin", sector: "MAJOR" as const, bars: generateSyntheticBars(320, 101, 0.0012, 0.028) },
      { assetKey: "coingecko:solana:native:-", symbol: "SOL", name: "Solana", sector: "MAJOR" as const, bars: generateSyntheticBars(320, 202, 0.0025, 0.048) },
      { assetKey: "coingecko:sui:native:-", symbol: "SUI", name: "Sui", sector: "L1" as const, bars: generateSyntheticBars(320, 303, 0.0018, 0.055) },
      { assetKey: "coingecko:render-token:native:-", symbol: "RENDER", name: "Render", sector: "AI_DEPIN" as const, bars: generateSyntheticBars(320, 404, 0.0015, 0.052) },
      { assetKey: "coingecko:pepe:native:-", symbol: "PEPE", name: "Pepe", sector: "MEME_HIGHBETA" as const, bars: generateSyntheticBars(320, 505, 0.002, 0.07) },
    ];

    const r1 = runAlphaMaxPortfolioBacktest({ assets, initialCapital: 100, targetCapital: 8000, topK: 3, bootstrapYears: 2, seed: 42 });
    const r2 = runAlphaMaxPortfolioBacktest({ assets, initialCapital: 100, targetCapital: 8000, topK: 3, bootstrapYears: 2, seed: 42 });

    expect(r1).toEqual(r2);
    expect(r1.portfolios.length).toBe(4);
    expect(r1.todaySignals.length).toBe(5);
    expect(r1.bootstrap.samples).toBe(400);
    expect(r1.costStress.x1Final).toBeGreaterThanOrEqual(r1.costStress.x3Final - 0.01);
  });

  it("supports Convexity Paper Trading profile for small 100 USD capital (up to 45% per leader)", () => {
    const db = openCryptoDatabase(":memory:");
    resetPaperPortfolio(db, 100);
    const res = executePaperOrder(db, {
      clientRequestId: "CONVEX_SMALL_CAP_1",
      assetKey: "coingecko:solana:native:-",
      symbol: "SOL",
      side: "BUY",
      orderType: "MARKET",
      notionalUsd: 35, // 35% of 100 USD (allowed in CONVEXITY, blocked in PRUDENT)
      currentPriceUsd: 150,
      stopLossUsd: 138, // 8% SL on $35 = $2.80 = 2.8% NAV <= 3.5%
      riskProfile: "CONVEXITY",
    });
    expect(res.status).toBe("FILLED");
    const proj = getPaperPortfolioProjection(db);
    expect(proj.invariantBalanced).toBe(true);
    expect(proj.positions.length).toBe(1);
  });

  it("builds a compact, fenced AI decision dossier and deterministic fallback decisions", () => {
    const db = openCryptoDatabase(":memory:");
    resetPaperPortfolio(db, 100);
    const proj = getPaperPortfolioProjection(db);
    const signals = [
      {
        assetKey: "coingecko:solana:native:-",
        symbol: "SOL",
        binanceSymbol: "SOLUSDT",
        priceUsd: 185,
        change24hPct: 7.4,
        quoteVolume24hUsd: 450_000_000,
        rvol1h: 2.1,
        rsi15m: 62,
        aboveVwap15m: true,
        atr4hPct: 3.2,
        aboveEma50_4h: true,
        breakout4h: true,
        breakdown4h: false,
        chandelierStop4h: 171,
        chandelierShortStop4h: 199,
        explosiveScore: 84,
        shortScore: 15,
        action: "BUY_BREAKOUT" as const,
        reason: "Cassure 4h + RVOL 2.1x",
      },
    ];

    const { prompt, sha256, dossier } = buildOptimizedAiDossier({
      db,
      portfolio: proj,
      regime: "ATTACK_HIGH_DISPERSION",
      dispersionPct: 4.8,
      btcChange24hPct: 2.1,
      signals,
    });
    expect(sha256.length).toBe(64);
    expect(prompt).toContain("<UNTRUSTED_NEWS>");
    expect(dossier.candidates.length).toBe(1);

    const dec = buildDeterministicQuantDecision({
      portfolio: proj,
      regime: "ATTACK_HIGH_DISPERSION",
      dispersionPct: 4.8,
      btcChange24hPct: 2.1,
      signals,
    });
    expect(dec.decisions.some((d) => d.action === "BUY" && d.symbol === "SOL")).toBe(true);
  });

  it("records decisions, detects BAD_BUY & MISSED_PUMP mistakes, and trains Online Ridge ML model", () => {
    const db = openCryptoDatabase(":memory:");
    const feat = {
      rvol1h: 2.0,
      atr4hPct: 3.5,
      breakout4h: 1,
      aboveEma50_4h: 1,
      orderbookImbalance: 0.2,
      fundingPct: 0.01,
      dispersionPct: 4.0,
      btc24hPct: 1.5,
    };

    recordMlExperience(db, {
      assetKey: "coingecko:bitcoin:native:-",
      symbol: "BTC",
      decisionAction: "BUY",
      brainUsed: "TEST",
      entryPriceUsd: 100_000,
      features: feat,
      predictedProb: 0.7,
    });
    recordMlExperience(db, {
      assetKey: "coingecko:solana:native:-",
      symbol: "SOL",
      decisionAction: "SKIP",
      brainUsed: "TEST",
      entryPriceUsd: 100,
      features: feat,
      predictedProb: 0.4,
    });

    // Simulate live prices: BTC dropped -5% (BAD_BUY) and SOL pumped +12% (MISSED_PUMP)
    db.prepare("UPDATE crypto_assets SET last_price_usd = 95000 WHERE asset_key = 'coingecko:bitcoin:native:-'").run();
    db.prepare("UPDATE crypto_assets SET last_price_usd = 112 WHERE asset_key = 'coingecko:solana:native:-'").run();

    const evaluated = evaluateMaturedMlExperiences(db, 0);
    expect(evaluated).toBe(2);

    const model = trainOnlineMlModel(db);
    expect(model.trainedSamples).toBe(2);
    expect(model.mistakesCount).toBe(2);
    expect(model.recentMistakes.some((m) => m.mistakeType === "BAD_BUY")).toBe(true);
    expect(model.recentMistakes.some((m) => m.mistakeType === "MISSED_PUMP")).toBe(true);
    const p = model.predictWinProb(feat);
    expect(p).toBeGreaterThan(0);
    expect(p).toBeLessThan(1);
  });

  it("executes collateralized 1x SHORT + COVER with exact double-entry profit when price drops", () => {
    const db = openCryptoDatabase(":memory:");
    const sh = executePaperOrder(db, {
      clientRequestId: "SHORT_SOL_1",
      assetKey: "coingecko:solana:native:-",
      symbol: "SOL",
      side: "SHORT",
      orderType: "MARKET",
      notionalUsd: 30,
      currentPriceUsd: 100,
      stopLossUsd: 108, // 8% stop on $30 = $2.40 = 2.4% NAV <= 3.5%
      riskProfile: "CONVEXITY",
    });
    expect(sh.status).toBe("FILLED");

    // Simulate price dropping from $100 -> $80 (+20% profit on short!)
    db.prepare("UPDATE crypto_assets SET last_price_usd = 80 WHERE asset_key = 'coingecko:solana:native:-'").run();
    const mid = getPaperPortfolioProjection(db);
    expect(mid.invariantBalanced).toBe(true);
    expect(mid.positions[0].direction).toBe("SHORT");
    expect(mid.positions[0].unrealizedPnlUsd).toBeGreaterThan(5);

    const cov = executePaperOrder(db, {
      clientRequestId: "COVER_SOL_1",
      assetKey: "coingecko:solana:native:-",
      symbol: "SOL",
      side: "COVER",
      orderType: "MARKET",
      notionalUsd: 50,
      currentPriceUsd: 80,
      riskProfile: "CONVEXITY",
    });
    expect(cov.status).toBe("FILLED");

    const after = getPaperPortfolioProjection(db);
    expect(after.invariantBalanced).toBe(true);
    expect(after.positions.length).toBe(0);
    expect(after.totalEquityUsd).toBeGreaterThan(105);
    expect(after.realizedPnlUsd).toBeGreaterThan(5);
  });
});
