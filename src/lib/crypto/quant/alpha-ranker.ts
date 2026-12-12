import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { MlFeatureVector, OnlineMlModelSummary } from "./online-ml";

export interface RankedAlphaCandidate {
  signal: IntradayBreakoutSignal;
  alphaLongScore: number;
  alphaShortScore: number;
  relStrengthBtcPct: number;
  intradaySharpeProxy: number;
  mlExpectedNetLongPct: number | null;
  mlExpectedNetShortPct: number | null;
  compositeRankScore: number;
}

/**
 * Cross-Sectional Institutional Alpha Ranker:
 * Fuses multi-timeframe velocity, relative strength vs BTC, volatility-adjusted momentum,
 * Binance aggressive taker buy flow, and Dual-Head Online ML expected net return E[r].
 */
export function rankAlphaCandidates(params: {
  signals: IntradayBreakoutSignal[];
  btcChange24hPct: number;
  mlModel?: OnlineMlModelSummary;
  getFeatures?: (sig: IntradayBreakoutSignal) => MlFeatureVector;
}): RankedAlphaCandidate[] {
  const { signals, btcChange24hPct, mlModel, getFeatures } = params;
  const mlActive = mlModel?.promotionStatus === "ACTIVE";

  const ranked = signals.map((s): RankedAlphaCandidate => {
    const relStrengthBtcPct = Number((s.change24hPct - btcChange24hPct).toFixed(2));
    const safeAtr = Math.max(1.5, s.atr4hPct);
    const intradaySharpeProxy = Number((s.change24hPct / safeAtr).toFixed(2));
    const taker = s.takerBuyPressure ?? 0;

    let mlExpectedNetLongPct: number | null = null;
    let mlExpectedNetShortPct: number | null = null;
    let mlLongBonus = 0;
    let mlShortBonus = 0;

    if (mlModel && getFeatures) {
      const feat = getFeatures(s);
      const probs = mlModel.predictProbs(feat);
      const expL = mlModel.predictExpectedReturn(feat, "LONG");
      const expS = mlModel.predictExpectedReturn(feat, "SHORT");
      mlExpectedNetLongPct = expL.expectedNetReturnPct;
      mlExpectedNetShortPct = expS.expectedNetReturnPct;

      const scale = mlActive ? 1.0 : 0.35;
      mlLongBonus = scale * (probs.edgeLong * 18 + Math.max(-12, Math.min(14, expL.expectedNetReturnPct * 4)));
      mlShortBonus = scale * (probs.edgeShort * 18 + Math.max(-12, Math.min(14, expS.expectedNetReturnPct * 4)));
    }

    const relLongBonus = Math.max(-10, Math.min(12, relStrengthBtcPct * 1.8));
    const relShortBonus = Math.max(-10, Math.min(12, -relStrengthBtcPct * 1.8));
    const sharpeBonus = Math.max(-8, Math.min(10, intradaySharpeProxy * 3.5));
    const flowLongBonus = taker * 12;
    const flowShortBonus = -taker * 12;
    const tsmom = s.tsmomForecast4h ?? 0;
    const tsmomLongBonus = tsmom * 14;
    const tsmomShortBonus = -tsmom * 14;

    const alphaLongScore = Number(
      Math.max(0, Math.min(100, s.explosiveScore + relLongBonus + sharpeBonus + flowLongBonus + tsmomLongBonus + mlLongBonus)).toFixed(1)
    );
    const alphaShortScore = Number(
      Math.max(0, Math.min(100, s.shortScore + relShortBonus - sharpeBonus + flowShortBonus + tsmomShortBonus + mlShortBonus)).toFixed(1)
    );

    // Penalize SHORT ranking if BTC is strongly green (>= +2.5%) so leaders rise cleanly to the top
    const effectiveShort = btcChange24hPct >= 2.5 ? alphaShortScore * 0.65 : alphaShortScore;
    const compositeRankScore = Number(Math.max(alphaLongScore, effectiveShort).toFixed(1));

    return {
      signal: s,
      alphaLongScore,
      alphaShortScore,
      relStrengthBtcPct,
      intradaySharpeProxy,
      mlExpectedNetLongPct,
      mlExpectedNetShortPct,
      compositeRankScore,
    };
  });

  return ranked.sort((a, b) => b.compositeRankScore - a.compositeRankScore);
}
