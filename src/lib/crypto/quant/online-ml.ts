import Database from "better-sqlite3";
import { withCryptoTransaction } from "../db/client";

/**
 * 14 orthogonal scientific features (all strictly causal / point-in-time at t).
 * Optional fields default cleanly for backwards compatibility with earlier 8-feature rows.
 */
export interface MlFeatureVector {
  rvol1h: number;
  atr4hPct: number;
  breakout4h: number; // 0 or 1
  breakdown4h?: number; // 0 or 1
  aboveEma50_4h: number; // 0 or 1
  aboveVwap15m?: number; // 0 or 1
  rsi15m?: number; // 0..100 (neutral 50)
  orderbookImbalance: number; // -1..+1
  fundingPct: number; // e.g. 0.01 = +0.01% per 8h
  fundingKnown?: number; // 1 if real funding available, 0 if missing
  dispersionPct: number;
  btc24hPct: number;
  kalmanVelPct?: number; // rolling 1D Kalman velocity (% / bar)
  hurst?: number; // rolling Hurst exponent (0.5 = random walk)
  fearGreed?: number; // 0..100 (neutral 50)
}

export interface MlTriClassProbs {
  pLong: number;
  pFlat: number;
  pShort: number;
  edgeLong: number; // pLong - pShort in [-1, +1]
  edgeShort: number; // pShort - pLong in [-1, +1]
  entropy: number; // normalized Shannon entropy in [0, 1] (0 = certain, 1 = max uncertainty)
}

export interface OnlineMlOosMetrics {
  oosSamples: number;
  purgedCount: number;
  brierOos: number | null;
  brierPriorOos: number | null;
  brierSkillScore: number | null; // 1 - brierOos / brierPriorOos (> 0 beats baseline)
  logLossOos: number | null;
  eceOos: number | null; // Expected Calibration Error [0, 1]
  directionalAccuracyOosPct: number | null;
}

export interface OnlineMlModelSummary {
  modelVersion: string;
  promotionStatus: "SHADOW" | "ACTIVE";
  promotionReason: string;
  trainedSamples: number;
  totalRecorded: number;
  liveAccuracyPct: number | null;
  mistakesCount: number;
  oosMetrics: OnlineMlOosMetrics;
  featureWeights: Record<string, number>; // Long-vs-Short directional weight (wLong - wShort)
  longWeights: Record<string, number>;
  shortWeights: Record<string, number>;
  recentMistakes: Array<{
    id: number;
    symbol: string;
    action: string;
    mistakeType: string;
    returnPct: number;
    lesson: string;
    createdAt: string;
  }>;
  predictProbs: (f: MlFeatureVector) => MlTriClassProbs;
  predictWinProb: (f: MlFeatureVector, side?: "LONG" | "SHORT") => number;
  computeSizingMultiplier: (f: MlFeatureVector, side: "LONG" | "SHORT") => number;
}

export const ML_FEATURE_KEYS = [
  "rvol1h",
  "atr4hPct",
  "breakout4h",
  "breakdown4h",
  "aboveEma50_4h",
  "aboveVwap15m",
  "rsi15m",
  "orderbookImbalance",
  "fundingPct",
  "dispersionPct",
  "btc24hPct",
  "kalmanVelPct",
  "hurst",
  "fearGreed",
] as const;

type FeatureKey = (typeof ML_FEATURE_KEYS)[number];

const NUM_FEATURES = ML_FEATURE_KEYS.length;
const NUM_CLASSES = 3; // 0 = LONG, 1 = FLAT, 2 = SHORT
const CLASS_LONG = 0;
const CLASS_FLAT = 1;
const CLASS_SHORT = 2;

// Round-trip cost + slippage hurdle (0.25% + 0.10% safety buffer = 0.35%)
export const DIRECTIONAL_HURDLE_PCT = 0.35;
// Purged walk-forward embargo (60 minutes) to eliminate temporal label leakage
export const EMBARGO_MS = 60 * 60 * 1000;
// Exponential time-decay half-life (7 days) for non-stationary crypto regimes
const HALF_LIFE_DAYS = 7;

// Empirically grounded Bayesian priors for [LONG, FLAT, SHORT]
const PRIOR_W: [number[], number[], number[]] = [
  // LONG prior weights
  [
    0.35, // rvol1h
    0.05, // atr4hPct
    0.55, // breakout4h
    -0.5, // breakdown4h
    0.45, // aboveEma50_4h
    0.35, // aboveVwap15m
    0.1, // rsi15m
    0.3, // orderbookImbalance
    -0.35, // fundingPct (crowded longs = bearish)
    0.2, // dispersionPct
    0.35, // btc24hPct
    0.3, // kalmanVelPct
    0.15, // hurst
    0.1, // fearGreed
  ],
  // FLAT prior weights (low vol, low RVOL, no breakout/breakdown)
  [
    -0.25, // rvol1h
    -0.2, // atr4hPct
    -0.35, // breakout4h
    -0.35, // breakdown4h
    0.0, // aboveEma50_4h
    0.0, // aboveVwap15m
    0.0, // rsi15m
    0.0, // orderbookImbalance
    0.0, // fundingPct
    -0.15, // dispersionPct
    0.0, // btc24hPct
    0.0, // kalmanVelPct
    -0.15, // hurst (mean-reverting / noisy -> flat)
    0.0, // fearGreed
  ],
  // SHORT prior weights
  [
    0.3, // rvol1h (volume confirms breakdown)
    0.1, // atr4hPct (crash vol)
    -0.5, // breakout4h
    0.55, // breakdown4h
    -0.45, // aboveEma50_4h
    -0.35, // aboveVwap15m
    -0.15, // rsi15m
    -0.3, // orderbookImbalance
    0.25, // fundingPct (positive funding in downtrend = vulnerable longs)
    0.1, // dispersionPct
    -0.35, // btc24hPct
    -0.3, // kalmanVelPct
    0.1, // hurst
    -0.1, // fearGreed
  ],
];

const PRIOR_B: [number, number, number] = [-0.15, 0.25, -0.15];

function safeNum(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function clip(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Robust winsorized feature vectorization (strictly finite, bounded in ~[-2, +2]).
 * Missing values map cleanly to neutral 0 rather than distorting extreme tails.
 */
export function vectorizeFeatures(f: MlFeatureVector): number[] {
  const rvol = clip(safeNum(f.rvol1h, 1.0), 0, 5) / 2 - 0.5; // 1.0 -> 0
  const atr = clip(safeNum(f.atr4hPct, 3.0), 0, 15) / 5 - 0.6; // 3% -> 0
  const brkUp = safeNum(f.breakout4h, 0) >= 0.5 ? 1 : -0.35;
  const brkDn = safeNum(f.breakdown4h, 0) >= 0.5 ? 1 : -0.35;
  const ema50 = safeNum(f.aboveEma50_4h, 0.5) >= 0.5 ? 1 : -1;
  const vwap = f.aboveVwap15m === undefined ? 0 : safeNum(f.aboveVwap15m, 0.5) >= 0.5 ? 1 : -1;
  const rsi = (clip(safeNum(f.rsi15m, 50), 0, 100) - 50) / 25; // [0..100] -> [-2..+2]
  const ob = clip(safeNum(f.orderbookImbalance, 0), -1, 1);
  const fundingKnown = f.fundingKnown === undefined ? (f.fundingPct !== 0 ? 1 : 0) : safeNum(f.fundingKnown, 0);
  const funding = fundingKnown > 0 ? clip(safeNum(f.fundingPct, 0), -0.15, 0.15) * 10 : 0;
  const disp = clip(safeNum(f.dispersionPct, 3.0), 0, 15) / 5 - 0.6;
  const btc = clip(safeNum(f.btc24hPct, 0), -10, 10) / 5;
  const kalman = clip(safeNum(f.kalmanVelPct, 0), -5, 5) / 2;
  const hurst = (clip(safeNum(f.hurst, 0.5), 0.1, 0.9) - 0.5) * 4; // [0.1..0.9] -> [-1.6..+1.6]
  const fg = (clip(safeNum(f.fearGreed, 50), 0, 100) - 50) / 30;
  return [rvol, atr, brkUp, brkDn, ema50, vwap, rsi, ob, funding, disp, btc, kalman, hurst, fg];
}

function softmax3(logits: [number, number, number]): [number, number, number] {
  const m = Math.max(logits[0], logits[1], logits[2]);
  const e0 = Math.exp(clip(logits[0] - m, -30, 0));
  const e1 = Math.exp(clip(logits[1] - m, -30, 0));
  const e2 = Math.exp(clip(logits[2] - m, -30, 0));
  const s = e0 + e1 + e2 || 1;
  return [e0 / s, e1 / s, e2 / s];
}

function predictWithParams(
  x: number[],
  W: [number[], number[], number[]],
  B: [number, number, number]
): MlTriClassProbs {
  const logits: [number, number, number] = [B[0], B[1], B[2]];
  for (let c = 0; c < NUM_CLASSES; c++) {
    let z = B[c];
    for (let j = 0; j < NUM_FEATURES; j++) {
      z += W[c][j] * x[j];
    }
    logits[c] = z;
  }
  const [pLong, pFlat, pShort] = softmax3(logits);
  const rawEntropy =
    -(
      pLong * Math.log(Math.max(1e-9, pLong)) +
      pFlat * Math.log(Math.max(1e-9, pFlat)) +
      pShort * Math.log(Math.max(1e-9, pShort))
    ) / Math.log(3);

  return {
    pLong: Number(pLong.toFixed(4)),
    pFlat: Number(pFlat.toFixed(4)),
    pShort: Number(pShort.toFixed(4)),
    edgeLong: Number((pLong - pShort).toFixed(4)),
    edgeShort: Number((pShort - pLong).toFixed(4)),
    entropy: Number(clip(rawEntropy, 0, 1).toFixed(4)),
  };
}

/**
 * Pure causal 3-class market direction label net of round-trip fees & slippage (~0.35%).
 * Completely decoupled from the agent's action to prevent label-action confounding.
 */
export function computeDirectionalClass(realizedReturnPct: number): 0 | 1 | 2 {
  if (realizedReturnPct >= DIRECTIONAL_HURDLE_PCT) return CLASS_LONG;
  if (realizedReturnPct <= -DIRECTIONAL_HURDLE_PCT) return CLASS_SHORT;
  return CLASS_FLAT;
}

/**
 * Logs EVERY AI/Quant decision (including SKIP/HOLD) into paper_ml_experiences.
 * For HOLD, `positionDirection` ("LONG" | "SHORT") is stored in the feature payload so
 * SHORT HOLDs are evaluated with the exact right sign (never confused with LONG!).
 */
export function recordMlExperience(
  db: Database.Database,
  params: {
    assetKey: string;
    symbol: string;
    decisionAction: "BUY" | "SELL" | "SHORT" | "COVER" | "HOLD" | "SKIP";
    positionDirection?: "LONG" | "SHORT";
    brainUsed: string;
    entryPriceUsd: number;
    features: MlFeatureVector;
    predictedProb: number;
    createdAt?: string;
  }
): void {
  const payload = {
    ...params.features,
    ...(params.positionDirection ? { _positionDirection: params.positionDirection } : {}),
  };
  const ts = params.createdAt ?? new Date().toISOString();
  withCryptoTransaction(db, () => {
    db.prepare(
      `INSERT INTO paper_ml_experiences
       (asset_key, symbol, decision_action, brain_used, entry_price_usd, features_json, predicted_prob, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.assetKey,
      params.symbol.toUpperCase(),
      params.decisionAction,
      params.brainUsed,
      params.entryPriceUsd,
      JSON.stringify(payload),
      Number(clip(safeNum(params.predictedProb, 0.5), 0.001, 0.999).toFixed(4)),
      ts
    );
  });
}

/**
 * Evaluates matured experiences (default >= 60 minutes old) against live market prices.
 * Fixes SHORT HOLD sign inversion by reading `_positionDirection` (falling back to current open position).
 */
export function evaluateMaturedMlExperiences(
  db: Database.Database,
  minAgeMinutes = 60
): number {
  const cutoff = new Date(Date.now() - minAgeMinutes * 60_000).toISOString();
  const pending = db
    .prepare(
      `SELECT e.id, e.asset_key, e.symbol, e.decision_action, e.entry_price_usd, e.features_json, a.last_price_usd
       FROM paper_ml_experiences e
       JOIN crypto_assets a ON a.asset_key = e.asset_key
       WHERE e.evaluated_at IS NULL AND e.created_at <= ? AND a.last_price_usd IS NOT NULL AND a.last_price_usd > 0
       LIMIT 150`
    )
    .all(cutoff) as Array<{
    id: number;
    asset_key: string;
    symbol: string;
    decision_action: "BUY" | "SELL" | "SHORT" | "COVER" | "HOLD" | "SKIP";
    entry_price_usd: number;
    features_json: string;
    last_price_usd: number;
  }>;

  if (!pending.length) return 0;

  // Lookup current open position directions as fallback for legacy HOLD rows without _positionDirection
  const openDirs = new Map<string, "LONG" | "SHORT">();
  try {
    const posRows = db
      .prepare("SELECT asset_key, direction FROM paper_positions WHERE qty_atomic != '0'")
      .all() as Array<{ asset_key: string; direction: string }>;
    for (const p of posRows) {
      openDirs.set(p.asset_key, p.direction === "SHORT" ? "SHORT" : "LONG");
    }
  } catch {
    // ignore
  }

  const now = new Date().toISOString();
  const upd = db.prepare(
    `UPDATE paper_ml_experiences
     SET evaluated_at = ?, realized_price_usd = ?, realized_return_pct = ?,
         outcome_label = ?, mistake_type = ?, lesson_note = ?
     WHERE id = ?`
  );

  let evaluated = 0;
  withCryptoTransaction(db, () => {
    for (const row of pending) {
      const retPct = ((row.last_price_usd - row.entry_price_usd) / row.entry_price_usd) * 100;
      let parsedDir: "LONG" | "SHORT" | null = null;
      try {
        const f = JSON.parse(row.features_json) as { _positionDirection?: string };
        if (f._positionDirection === "SHORT" || f._positionDirection === "LONG") {
          parsedDir = f._positionDirection;
        }
      } catch {
        // ignore
      }
      const holdDir: "LONG" | "SHORT" = parsedDir ?? openDirs.get(row.asset_key) ?? "LONG";

      let outcome = 1;
      let mistakeType = "NONE";
      let lesson = `Décision ${row.decision_action} cohérente (${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)} %).`;

      if (row.decision_action === "BUY" || (row.decision_action === "HOLD" && holdDir === "LONG")) {
        if (retPct <= -1.2) {
          outcome = 0;
          mistakeType = "BAD_BUY";
          lesson = `Bêtise LONG (${row.decision_action}) sur ${row.symbol} : chute de ${retPct.toFixed(2)} % après signal.`;
        } else if (retPct < DIRECTIONAL_HURDLE_PCT) {
          outcome = 0;
          mistakeType = "NONE";
          lesson = `LONG neutre/frais sur ${row.symbol} (${retPct.toFixed(2)} %).`;
        }
      } else if (row.decision_action === "SHORT" || (row.decision_action === "HOLD" && holdDir === "SHORT")) {
        // SHORT wins when price DROPS (retPct <= -0.35%)
        if (retPct >= 1.2) {
          outcome = 0;
          mistakeType = "BAD_SHORT";
          lesson = `Bêtise SHORT (${row.decision_action}) sur ${row.symbol} : rebond de +${retPct.toFixed(2)} % contre la position.`;
        } else if (retPct > -DIRECTIONAL_HURDLE_PCT) {
          outcome = 0;
          mistakeType = "NONE";
          lesson = `SHORT neutre/frais sur ${row.symbol} (${retPct.toFixed(2)} %).`;
        } else {
          outcome = 1;
          mistakeType = "NONE";
          lesson = `SHORT gagnant sur ${row.symbol} : baisse de ${retPct.toFixed(2)} % capturée.`;
        }
      } else if (row.decision_action === "SELL") {
        if (retPct >= 3.0) {
          outcome = 0;
          mistakeType = "PREMATURE_SELL";
          lesson = `Vente LONG trop tôt sur ${row.symbol} : le prix a continué de monter de +${retPct.toFixed(2)} %.`;
        }
      } else if (row.decision_action === "COVER") {
        if (retPct <= -3.0) {
          outcome = 0;
          mistakeType = "PREMATURE_COVER";
          lesson = `Clôture SHORT trop tôt sur ${row.symbol} : le prix a encore chuté de ${retPct.toFixed(2)} %.`;
        }
      } else if (row.decision_action === "SKIP") {
        if (retPct >= 3.5) {
          outcome = 0;
          mistakeType = "MISSED_PUMP";
          lesson = `Opportunité LONG ratée sur ${row.symbol} : +${retPct.toFixed(2)} % ignoré.`;
        } else if (retPct <= -3.5) {
          outcome = 0;
          mistakeType = "MISSED_SHORT";
          lesson = `Opportunité SHORT ratée sur ${row.symbol} : chute de ${retPct.toFixed(2)} % ignorée.`;
        }
      }

      upd.run(now, row.last_price_usd, Number(retPct.toFixed(3)), outcome, mistakeType, lesson, row.id);
      evaluated++;
    }
  });
  return evaluated;
}

interface TrainingSample {
  x: number[];
  yClass: 0 | 1 | 2; // 0=LONG, 1=FLAT, 2=SHORT
  tsMs: number;
  evaluatedAtMs: number;
  weight: number;
}

/**
 * Fits 3-class Softmax Logistic Regression with L2 shrinkage toward empirical Bayesian priors
 * and exponential time-decay weighting (handles non-stationary crypto regimes without overfitting).
 */
function fitSoftmaxRidge(
  samples: TrainingSample[],
  l2Prior = 4.0,
  epochs = 70,
  lr = 0.08
): { W: [number[], number[], number[]]; B: [number, number, number] } {
  const W: [number[], number[], number[]] = [
    [...PRIOR_W[0]],
    [...PRIOR_W[1]],
    [...PRIOR_W[2]],
  ];
  const B: [number, number, number] = [...PRIOR_B];
  if (samples.length === 0) return { W, B };

  const totalW = samples.reduce((s, a) => s + a.weight, 0) || 1;

  for (let epoch = 0; epoch < epochs; epoch++) {
    const gW: [number[], number[], number[]] = [
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
      new Array(NUM_FEATURES).fill(0),
    ];
    const gB: [number, number, number] = [0, 0, 0];

    for (const s of samples) {
      const probs = predictWithParams(s.x, W, B);
      const pArr = [probs.pLong, probs.pFlat, probs.pShort];
      for (let c = 0; c < NUM_CLASSES; c++) {
        const diff = (pArr[c] - (s.yClass === c ? 1 : 0)) * s.weight;
        gB[c] += diff;
        for (let j = 0; j < NUM_FEATURES; j++) {
          gW[c][j] += diff * s.x[j];
        }
      }
    }

    const step = lr / (1 + epoch * 0.015);
    for (let c = 0; c < NUM_CLASSES; c++) {
      const regB = (l2Prior * 0.5 * (B[c] - PRIOR_B[c])) / totalW;
      B[c] = clip(B[c] - step * (gB[c] / totalW + regB), -2.5, 2.5);
      for (let j = 0; j < NUM_FEATURES; j++) {
        const regW = (l2Prior * (W[c][j] - PRIOR_W[c][j])) / totalW;
        W[c][j] = clip(W[c][j] - step * (gW[c][j] / totalW + regW), -2.5, 2.5);
      }
    }
  }

  return { W, B };
}

function evaluateOosMetrics(
  oosSamples: TrainingSample[],
  W: [number[], number[], number[]],
  B: [number, number, number],
  classPriorProbs: [number, number, number]
): Omit<OnlineMlOosMetrics, "purgedCount"> {
  if (oosSamples.length === 0) {
    return {
      oosSamples: 0,
      brierOos: null,
      brierPriorOos: null,
      brierSkillScore: null,
      logLossOos: null,
      eceOos: null,
      directionalAccuracyOosPct: null,
    };
  }

  let brierSum = 0;
  let brierPriorSum = 0;
  let logLossSum = 0;
  let dirTotal = 0;
  let dirCorrect = 0;

  // 5-bin Expected Calibration Error (ECE) on max predicted probability
  const bins = Array.from({ length: 5 }, () => ({ count: 0, confSum: 0, accSum: 0 }));

  for (const s of oosSamples) {
    const p = predictWithParams(s.x, W, B);
    const pArr = [p.pLong, p.pFlat, p.pShort];
    let bModel = 0;
    let bPrior = 0;
    for (let c = 0; c < NUM_CLASSES; c++) {
      const y = s.yClass === c ? 1 : 0;
      bModel += (pArr[c] - y) ** 2;
      bPrior += (classPriorProbs[c] - y) ** 2;
    }
    brierSum += bModel;
    brierPriorSum += bPrior;
    logLossSum += -Math.log(Math.max(1e-6, pArr[s.yClass]));

    const predClass = pArr[0] >= pArr[1] && pArr[0] >= pArr[2] ? 0 : pArr[2] >= pArr[1] ? 2 : 1;
    const maxConf = Math.max(pArr[0], pArr[1], pArr[2]);
    const binIdx = Math.min(4, Math.floor(maxConf * 5));
    bins[binIdx].count += 1;
    bins[binIdx].confSum += maxConf;
    bins[binIdx].accSum += predClass === s.yClass ? 1 : 0;

    if (s.yClass !== CLASS_FLAT) {
      dirTotal++;
      const dirPred = p.pLong >= p.pShort ? CLASS_LONG : CLASS_SHORT;
      if (dirPred === s.yClass) dirCorrect++;
    }
  }

  const n = oosSamples.length;
  const brierOos = brierSum / n;
  const brierPriorOos = brierPriorSum / n;
  const brierSkillScore = brierPriorOos > 1e-6 ? 1 - brierOos / brierPriorOos : 0;
  const logLossOos = logLossSum / n;

  let ece = 0;
  for (const b of bins) {
    if (b.count > 0) {
      ece += (b.count / n) * Math.abs(b.accSum / b.count - b.confSum / b.count);
    }
  }

  return {
    oosSamples: n,
    brierOos: Number(brierOos.toFixed(4)),
    brierPriorOos: Number(brierPriorOos.toFixed(4)),
    brierSkillScore: Number(brierSkillScore.toFixed(4)),
    logLossOos: Number(logLossOos.toFixed(4)),
    eceOos: Number(ece.toFixed(4)),
    directionalAccuracyOosPct: dirTotal > 0 ? Number(((dirCorrect / dirTotal) * 100).toFixed(1)) : null,
  };
}

/**
 * Trains the 3-class Softmax Online ML model with:
 * - Rolling window of the 600 MOST RECENT evaluated experiences (never frozen on oldest rows)
 * - Purged chronological walk-forward split (70% train | max(60m, actual eval horizon) embargo | 30% OOS)
 * - Exponential time-decay weighting (7-day half-life)
 * - Multiclass Brier Score, Brier Skill Score vs baseline, Log-Loss & ECE OOS
 * - Automatic Anti-Overfitting Promotion Gate (SHADOW until statistically beating baseline OOS across >= 8 distinct cycles)
 */
export function trainOnlineMlModel(db: Database.Database): OnlineMlModelSummary {
  const totalRow = db.prepare("SELECT COUNT(*) AS c FROM paper_ml_experiences").get() as { c: number };
  const evalRowsDesc = db
    .prepare(
      `SELECT id, symbol, decision_action, features_json, outcome_label, mistake_type, realized_return_pct, lesson_note, created_at, evaluated_at
       FROM paper_ml_experiences
       WHERE evaluated_at IS NOT NULL AND realized_return_pct IS NOT NULL
       ORDER BY created_at DESC, id DESC
       LIMIT 600`
    )
    .all() as Array<{
    id: number;
    symbol: string;
    decision_action: string;
    features_json: string;
    outcome_label: number | null;
    mistake_type: string | null;
    realized_return_pct: number;
    lesson_note: string | null;
    created_at: string;
    evaluated_at: string | null;
  }>;
  // Restore chronological ascending order over the rolling window of latest 600 experiences
  const evalRows = evalRowsDesc.reverse();

  const nowMs = Date.now();
  const samples: TrainingSample[] = [];
  for (const r of evalRows) {
    try {
      const feat = JSON.parse(r.features_json) as MlFeatureVector;
      const tsMs = new Date(r.created_at).getTime();
      const safeTs = Number.isFinite(tsMs) ? tsMs : nowMs;
      const evalMsRaw = r.evaluated_at ? new Date(r.evaluated_at).getTime() : safeTs;
      const safeEvalMs = Number.isFinite(evalMsRaw) ? evalMsRaw : safeTs;
      const ageDays = Math.max(0, (nowMs - safeTs) / (24 * 3600 * 1000));
      const decayWeight = Math.exp((-Math.LN2 * ageDays) / HALF_LIFE_DAYS);
      samples.push({
        x: vectorizeFeatures(feat),
        yClass: computeDirectionalClass(r.realized_return_pct),
        tsMs: safeTs,
        evaluatedAtMs: safeEvalMs,
        weight: Math.max(0.05, decayWeight),
      });
    } catch {
      // skip malformed
    }
  }

  // Count distinct 5-minute time buckets so 6 correlated coins logged in a single cycle cannot inflate sample independence
  const distinctTimeBuckets = new Set(samples.map((s) => Math.floor(s.tsMs / (5 * 60_000)))).size;

  // 1. Purged Walk-Forward Validation (70% train | dynamic embargo >= 60m | 30% OOS test)
  let oosMetrics: OnlineMlOosMetrics = {
    oosSamples: 0,
    purgedCount: 0,
    brierOos: null,
    brierPriorOos: null,
    brierSkillScore: null,
    logLossOos: null,
    eceOos: null,
    directionalAccuracyOosPct: null,
  };

  if (samples.length >= 16) {
    const splitIdx = Math.floor(samples.length * 0.7);
    const oosSlice = samples.slice(splitIdx);
    const oosStartTs = oosSlice[0]?.tsMs ?? nowMs;
    const rawTrainSlice = samples.slice(0, splitIdx);
    // Purge any training sample whose evaluation horizon (max of 60m or actual evaluated_at) overlaps OOS start
    const purgedTrainSlice = rawTrainSlice.filter(
      (s) => Math.max(s.tsMs + EMBARGO_MS, s.evaluatedAtMs) <= oosStartTs
    );
    const purgedCount = rawTrainSlice.length - purgedTrainSlice.length;

    // Empirical class frequency baseline from training window only (zero leakage!)
    const counts = [1, 1, 1]; // Laplace smoothing
    for (const s of purgedTrainSlice) counts[s.yClass]++;
    const tot = counts[0] + counts[1] + counts[2];
    const priorProbs: [number, number, number] = [counts[0] / tot, counts[1] / tot, counts[2] / tot];

    if (purgedTrainSlice.length >= 8 && oosSlice.length >= 4) {
      const oosModel = fitSoftmaxRidge(purgedTrainSlice, 4.0, 70, 0.08);
      const evalRes = evaluateOosMetrics(oosSlice, oosModel.W, oosModel.B, priorProbs);
      oosMetrics = { ...evalRes, purgedCount };
    } else {
      oosMetrics.purgedCount = purgedCount;
    }
  }

  // 2. Anti-Overfitting Promotion Gate
  const minTrain = 24;
  const minOos = 8;
  const minDistinctCycles = 8;
  const minSkill = 0.02;
  const maxEce = 0.22;

  let promotionStatus: "SHADOW" | "ACTIVE" = "SHADOW";
  let promotionReason = `Mode SHADOW (anti-surapprentissage) : ${samples.length}/${minTrain} expériences évaluées (${distinctTimeBuckets}/${minDistinctCycles} cycles indépendants).`;

  if (
    samples.length >= minTrain &&
    distinctTimeBuckets >= minDistinctCycles &&
    oosMetrics.oosSamples >= minOos &&
    oosMetrics.brierSkillScore !== null
  ) {
    if (oosMetrics.brierSkillScore > minSkill && (oosMetrics.eceOos ?? 1) <= maxEce) {
      promotionStatus = "ACTIVE";
      promotionReason = `ML PROMU ACTIF : Brier Skill OOS +${(oosMetrics.brierSkillScore * 100).toFixed(1)} % vs baseline (ECE ${((oosMetrics.eceOos ?? 0) * 100).toFixed(1)} %, ${oosMetrics.oosSamples} pts OOS purgés).`;
    } else {
      promotionStatus = "SHADOW";
      promotionReason = `Mode SHADOW (garde anti-surapprentissage) : Brier Skill OOS ${(oosMetrics.brierSkillScore * 100).toFixed(1)} % (seuil > +2 %) ou ECE trop élevée — priors conservés.`;
    }
  }

  // 3. Fit final production weights (only deviate from priors when >= 8 samples; stronger shrinkage in SHADOW)
  const finalFit =
    samples.length >= 8
      ? fitSoftmaxRidge(samples, promotionStatus === "ACTIVE" ? 3.5 : 8.0, 70, 0.08)
      : { W: PRIOR_W, B: PRIOR_B };

  const featureWeights: Record<string, number> = {};
  const longWeights: Record<string, number> = {};
  const shortWeights: Record<string, number> = {};
  ML_FEATURE_KEYS.forEach((k: FeatureKey, idx: number) => {
    longWeights[k] = Number(finalFit.W[CLASS_LONG][idx].toFixed(3));
    shortWeights[k] = Number(finalFit.W[CLASS_SHORT][idx].toFixed(3));
    featureWeights[k] = Number((finalFit.W[CLASS_LONG][idx] - finalFit.W[CLASS_SHORT][idx]).toFixed(3));
  });

  const actionEvaluated = evalRows.filter((r) => r.outcome_label !== null);
  const wins = actionEvaluated.filter((r) => r.outcome_label === 1).length;
  const mistakes = [...evalRows]
    .reverse()
    .filter((r) => r.mistake_type && r.mistake_type !== "NONE");

  const predictProbs = (f: MlFeatureVector): MlTriClassProbs => {
    const x = vectorizeFeatures(f);
    // In SHADOW mode, blend 75% priors + 25% learned to avoid small-sample noise
    if (promotionStatus === "SHADOW") {
      const pPrior = predictWithParams(x, PRIOR_W, PRIOR_B);
      const pFit = predictWithParams(x, finalFit.W, finalFit.B);
      const pLong = Number((0.75 * pPrior.pLong + 0.25 * pFit.pLong).toFixed(4));
      const pFlat = Number((0.75 * pPrior.pFlat + 0.25 * pFit.pFlat).toFixed(4));
      const pShort = Number(Math.max(0, 1 - pLong - pFlat).toFixed(4));
      const blendedEntropy =
        -(
          pLong * Math.log(Math.max(1e-9, pLong)) +
          pFlat * Math.log(Math.max(1e-9, pFlat)) +
          pShort * Math.log(Math.max(1e-9, pShort))
        ) / Math.log(3);
      return {
        pLong,
        pFlat,
        pShort,
        edgeLong: Number((pLong - pShort).toFixed(4)),
        edgeShort: Number((pShort - pLong).toFixed(4)),
        entropy: Number(clip(blendedEntropy, 0, 1).toFixed(4)),
      };
    }
    return predictWithParams(x, finalFit.W, finalFit.B);
  };

  const predictWinProb = (f: MlFeatureVector, side: "LONG" | "SHORT" = "LONG"): number => {
    const p = predictProbs(f);
    return side === "SHORT" ? p.pShort : p.pLong;
  };

  const computeSizingMultiplier = (f: MlFeatureVector, side: "LONG" | "SHORT"): number => {
    // Anti-overfitting guarantee: in SHADOW mode, never alter sizing
    if (promotionStatus !== "ACTIVE") return 1.0;
    const p = predictProbs(f);
    const edge = side === "SHORT" ? p.edgeShort : p.edgeLong;
    // Calibrated edge multiplier in [0.55, 1.25]
    if (edge <= -0.15) return 0.55;
    if (edge < 0.05) return 0.85;
    if (edge >= 0.25) return 1.25;
    if (edge >= 0.12) return 1.1;
    return 1.0;
  };

  return {
    modelVersion: "Softmax-Ridge-L2-OOS-v2",
    promotionStatus,
    promotionReason,
    trainedSamples: samples.length,
    totalRecorded: totalRow?.c ?? 0,
    liveAccuracyPct:
      oosMetrics.directionalAccuracyOosPct ??
      (actionEvaluated.length > 0 ? Number(((wins / actionEvaluated.length) * 100).toFixed(1)) : null),
    mistakesCount: mistakes.length,
    oosMetrics,
    featureWeights,
    longWeights,
    shortWeights,
    recentMistakes: mistakes.slice(0, 8).map((m) => ({
      id: m.id,
      symbol: m.symbol,
      action: m.decision_action,
      mistakeType: m.mistake_type ?? "NONE",
      returnPct: m.realized_return_pct,
      lesson: m.lesson_note ?? "",
      createdAt: m.created_at,
    })),
    predictProbs,
    predictWinProb,
    computeSizingMultiplier,
  };
}
