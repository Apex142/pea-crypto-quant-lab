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
  edgeLong: number;
  edgeShort: number;
  entropy: number;
}

export interface OnlineMlOosMetrics {
  oosSamples: number;
  purgedCount: number;
  brierOos: number | null;
  brierPriorOos: number | null;
  brierSkillScore: number | null;
  logLossOos: number | null;
  eceOos: number | null;
  directionalAccuracyOosPct: number | null;
  calibratedTemperature?: number;
}

export type BanditArmId = "MOMENTUM_LONG" | "MEAN_REVERT_LONG" | "BREAKDOWN_SHORT" | "DEFENSIVE_CASH";

export interface BanditArmStats {
  arm: BanditArmId;
  pulls: number;
  discountedWinRatePct: number;
  avgNetReturnPct: number;
  ucbScore: number;
}

export interface RegimeBanditSummary {
  recommendedArm: BanditArmId;
  sizingTilt: number; // bounded [0.80, 1.20]
  arms: BanditArmStats[];
  rationale: string;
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
  bandit?: RegimeBanditSummary;
  featureWeights: Record<string, number>;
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

export interface TrainingSample {
  x: number[];
  yClass: 0 | 1 | 2;
  tsMs: number;
  evaluatedAtMs: number;
  weight: number;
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

export type FeatureKey = (typeof ML_FEATURE_KEYS)[number];
export const NUM_FEATURES = ML_FEATURE_KEYS.length;
export const NUM_CLASSES = 3;
export const CLASS_LONG = 0;
export const CLASS_FLAT = 1;
export const CLASS_SHORT = 2;
export const DIRECTIONAL_HURDLE_PCT = 0.35;
export const EMBARGO_MS = 60 * 60 * 1000;
export const HALF_LIFE_DAYS = 7;
