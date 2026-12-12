import { IntradayBreakoutSignal } from "../execution/live-autopilot";
import { MlFeatureVector, OnlineMlModelSummary } from "./online-ml";
import { computeIdiosyncraticAlpha, SqueezeAlphaMetrics } from "./squeeze-alpha";

export interface RankedAlphaCandidate {
  signal: IntradayBreakoutSignal;
  alphaLongScore: number;
  alphaShortScore: number;
  relStrengthBtcPct: number;
  intradaySharpeProxy: number;
  idiosyncraticAlpha: number;
  mlExpectedNetLongPct: number | null;
  mlExpectedNetShortPct: number | null;
  compositeRankScore: number;
}

/**
 * Cross-Sectional Institutional Alpha Ranker:
 * Fuses multi-timeframe velocity, beta-adjusted Idiosyncratic Alpha vs BTC,
 * Binance Futures ΔOpen Interest + Funding Squeeze-Fuel, taker buy flow, and Dual-Head Online ML E[r].
 */
export function rankAlphaCandidates(params: {
  signals: IntradayBreakoutSignal[];
  btcChange24hPct: number;
  mlModel?: OnlineMlModelSummary;
  getFeatures?: (sig: IntradayBreakoutSignal) => MlFeatureVector;
  squeezeBySym?: Map<string, SqueezeAlphaMetrics>;
}): RankedAlphaCandidate[] {
  const { signals, btcChange24hPct, mlModel, getFeatures, squeezeBySym } = params;
  const mlActive = mlModel?.promotionStatus === "ACTIVE";

  const ranked = signals.map((s): RankedAlphaCandidate => {
    const relStrengthBtcPct = Number((s.change24hPct - btcChange24hPct).toFixed(2));
    const safeAtr = Math.max(1.5, s.atr4hPct);
    const intradaySharpeProxy = Number((s.change24hPct / safeAtr).toFixed(2));
    const idiosyncraticAlpha = computeIdiosyncraticAlpha({
      symbol: s.symbol, change24hPct: s.change24hPct, btcChange24hPct, atr4hPct: s.atr4hPct,
    });
    const sq = squeezeBySym?.get(s.binanceSymbol);
    const enrichedSignal: IntradayBreakoutSignal = {
      ...s,
      idiosyncraticAlpha,
      oiChange4hPct: sq?.oiChange4hPct ?? null,
      squeezeState: sq?.squeezeState ?? "NEUTRAL",
    };
    const taker = s.takerBuyPressure ?? 0;

    let mlExpectedNetLongPct: number | null = null;
    let mlExpectedNetShortPct: number | null = null;
    let mlLongBonus = 0;
    let mlShortBonus = 0;

    if (mlModel && getFeatures) {
      const feat = getFeatures(enrichedSignal);
      const probs = mlModel.predictProbs(feat);
      const expL = mlModel.predictExpectedReturn(feat, "LONG");
      const expS = mlModel.predictExpectedReturn(feat, "SHORT");
      mlExpectedNetLongPct = expL.expectedNetReturnPct;
      mlExpectedNetShortPct = expS.expectedNetReturnPct;

      const scale = mlActive ? 1.0 : 0.35;
      mlLongBonus = scale * (probs.edgeLong * 18 + Math.max(-12, Math.min(14, expL.expectedNetReturnPct * 4)));
      mlShortBonus = scale * (probs.edgeShort * 18 + Math.max(-12, Math.min(14, expS.expectedNetReturnPct * 4)));
    }

    const idioLongBonus = Math.max(-10, Math.min(14, idiosyncraticAlpha * 5.5));
    const idioShortBonus = Math.max(-10, Math.min(14, -idiosyncraticAlpha * 5.5));
    const sharpeBonus = Math.max(-8, Math.min(10, intradaySharpeProxy * 3.5));
    const flowLongBonus = taker * 12;
    const flowShortBonus = -taker * 12;
    const tsmom = s.tsmomForecast4h ?? 0;
    const tsmomLongBonus = tsmom * 14;
    const tsmomShortBonus = -tsmom * 14;
    const sqLong = sq?.squeezeLongBonus ?? 0;
    const sqShort = sq?.squeezeShortBonus ?? 0;

    const alphaLongScore = Number(
      Math.max(0, Math.min(100, s.explosiveScore + idioLongBonus + sharpeBonus + flowLongBonus + tsmomLongBonus + sqLong + mlLongBonus)).toFixed(1)
    );
    const alphaShortScore = Number(
      Math.max(0, Math.min(100, s.shortScore + idioShortBonus - sharpeBonus + flowShortBonus + tsmomShortBonus + sqShort + mlShortBonus)).toFixed(1)
    );

    const effectiveShort = btcChange24hPct >= 2.5 ? alphaShortScore * 0.65 : alphaShortScore;
    const compositeRankScore = Number(Math.max(alphaLongScore, effectiveShort).toFixed(1));

    return {
      signal: enrichedSignal,
      alphaLongScore,
      alphaShortScore,
      relStrengthBtcPct,
      intradaySharpeProxy,
      idiosyncraticAlpha,
      mlExpectedNetLongPct,
      mlExpectedNetShortPct,
      compositeRankScore,
    };
  });

  return ranked.sort((a, b) => b.compositeRankScore - a.compositeRankScore);
}
