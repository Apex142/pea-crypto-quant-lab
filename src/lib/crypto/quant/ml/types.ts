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
  // V2 backward-compatible alpha & microstructure features (0 on V1 rows)
  relStrengthBtcPct?: number; // asset 24h return - BTC 24h return
  takerBuyPressure?: number; // 2 * takerBuyQuoteVol / quoteVol - 1 in [-1, +1]
  trendRegimeInteraction?: number; // non-linear trend x BTC regime interaction
}

export interface MlTriClassProbs {
  pLong: number;
  pFlat: number;
  pShort: number;
  edgeLong: number;
  edgeShort: number;
  entropy: number;
}

export interface ExpectedReturnPrediction {
  expectedRawReturnPct: number;
  expectedNetReturnPct: number; // net of round-trip cost (0.35%)
  lowerBoundNetPct: number; // conservative LCB = net - 0.85 * SE
  residualVolPct: number;
  positiveExpectancy: boolean;
}

export interface HedgeEnsembleSummary {
  slowWeight: number; // 14-day half-life expert weight
  fastWeight: number; // 3-day half-life expert weight
  timestampBucketsEvaluated: number;
}

export interface DriftMonitorSummary {
  status: "STABLE" | "DRIFT_ALERT";
  pageHinkleyStat: number;
  threshold: number;
  riskDampener: number; // 1.0 when STABLE, 0.78 on DRIFT_ALERT
  detail: string;
}

export interface KellySizingInput {
  features: MlFeatureVector;
  side: "LONG" | "SHORT";
  equityUsd: number;
  cashUsd: number;
  currentGrossExposureUsd: number;
  requestedAllocPct: number;
  stopDistanceFrac: number;
  roundTripCostPct?: number;
}

export interface KellySizingResult {
  notionalUsd: number;
  kellyFraction: number;
  sizingMultiplier: number;
  riskCapUsd: number;
  reason: string;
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
  returnMaeOosPct?: number | null;
  returnHitRateOosPct?: number | null;
  oosIndependentBlocks?: number;
  brierSkillLcb90?: number | null;
  validatedRecipeVersion?: string;
  returnMaeBaselineOosPct?: number | null;
  opportunityNetReturnOosPct?: number | null;
  opportunityNetReturnLcb90Pct?: number | null;
  economicTradeSamples?: number;
  brierMechanicalPriorOos?: number | null;
  brierSkillVsMechanical?: number | null;
  brierMechanicalSkillLcb90?: number | null;
}

export type BanditArmId = "MOMENTUM_LONG" | "MEAN_REVERT_LONG" | "BREAKDOWN_SHORT" | "DEFENSIVE_CASH";

export interface BanditArmStats {
  arm: BanditArmId;
  pulls: number;
  discountedWinRatePct: number;
  avgNetReturnPct: number;
  economicUtility: number;
  ucbScore: number;
}

export interface RegimeBanditSummary {
  recommendedArm: BanditArmId;
  sizingTilt: number; // bounded [0.85, 1.15]
  arms: BanditArmStats[];
  rationale: string;
}

export interface OnlineMlModelSummary {
  modelVersion: string;
  promotionStatus: "SHADOW" | "ACTIVE";
  promotionReason: string;
  trainedSamples: number;
  replayProgress?: { replayed: number; pending: number; expired: number };
  totalRecorded: number;
  liveAccuracyPct: number | null;
  mistakesCount: number;
  oosMetrics: OnlineMlOosMetrics;
  bandit?: RegimeBanditSummary;
  ensemble?: HedgeEnsembleSummary;
  drift?: DriftMonitorSummary;
  metaParams?: {
    l2Slow: number;
    l2Fast: number;
    fastHalfLifeDays: number;
    innerValBrier: number | null;
    tuned: boolean;
  };
  candidateDiagnostics?: { bandit: RegimeBanditSummary; drift: DriftMonitorSummary; temperature: number };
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
  predictCandidateProbs?: (f: MlFeatureVector) => MlTriClassProbs;
  predictCandidateExpectedReturn?: (f: MlFeatureVector, side?: "LONG" | "SHORT") => ExpectedReturnPrediction;
  predictWinProb: (f: MlFeatureVector, side?: "LONG" | "SHORT") => number;
  predictExpectedReturn: (f: MlFeatureVector, side?: "LONG" | "SHORT") => ExpectedReturnPrediction;
  computeSizingMultiplier: (f: MlFeatureVector, side: "LONG" | "SHORT") => number;
  computeKellySizing: (input: KellySizingInput) => KellySizingResult;
}

export interface TrainingSample {
  x: number[];
  yClass: 0 | 1 | 2;
  realizedReturnPct: number;
  tsMs: number;
  evaluatedAtMs: number;
  weight: number;
  replayNetPct?: { long: number | null; short: number | null };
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
  "relStrengthBtcPct",
  "takerBuyPressure",
  "trendRegimeInteraction",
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
