import { PaperPortfolioProjection } from "../../execution/paper-engine";
import { IntradayBreakoutSignal } from "../../execution/live-autopilot";
import { OnlineMlModelSummary } from "../../quant/online-ml";
import { AutonomousDecisionOutput, BrainExecutionContext, ITradingBrainStrategy } from "./types";

export interface QuantDecisionParams {
  portfolio: PaperPortfolioProjection;
  regime: "ATTACK_HIGH_DISPERSION" | "ATTACK_MODERATE" | "DEFENSIVE_CASH";
  dispersionPct: number; btcChange24hPct: number; signals: IntradayBreakoutSignal[];
  mlModel?: OnlineMlModelSummary; balancedCandidates?: boolean; allowShort?: boolean;
}

const isShortArmBleeding = (m?: OnlineMlModelSummary) => { const a = m?.bandit?.arms.find((x) => x.arm === "BREAKDOWN_SHORT"); return Boolean(m?.promotionStatus === "ACTIVE" && a && a.pulls >= 6 && a.discountedWinRatePct < 35 && a.avgNetReturnPct <= -0.5); };
const isLongArmBleeding = (m?: OnlineMlModelSummary) => { const a = m?.bandit?.arms.find((x) => x.arm === "MOMENTUM_LONG"); return Boolean(m?.promotionStatus === "ACTIVE" && a && a.pulls >= 6 && a.discountedWinRatePct < 30 && a.avgNetReturnPct <= -0.5); };
const isLongArmWinning = (m?: OnlineMlModelSummary) => { const a = m?.bandit?.arms.find((x) => x.arm === "MOMENTUM_LONG"); return Boolean(m?.promotionStatus === "ACTIVE" && a && a.pulls >= 4 && a.discountedWinRatePct >= 55 && a.avgNetReturnPct >= 0); };

function buildPositionDecisions(params: QuantDecisionParams, shortBleeding: boolean): AutonomousDecisionOutput["decisions"] {
  const { portfolio, regime, btcChange24hPct, signals } = params;
  const decisions: AutonomousDecisionOutput["decisions"] = [];

  for (const pos of portfolio.positions) {
    const sig = signals.find((s) => s.symbol === pos.symbol);
    const isShort = pos.direction === "SHORT";
    const marketRallySqueeze = btcChange24hPct >= 3.0 && (sig?.change24hPct ?? 0) >= 2.0 && pos.unrealizedPnlPct <= -0.25;
    const banditShortCut = shortBleeding && btcChange24hPct >= 1.5 && pos.unrealizedPnlPct <= -0.5;
    const shortSqueezeRisk =
      isShort &&
      ((regime !== "DEFENSIVE_CASH" && pos.unrealizedPnlPct <= -1.2) ||
        (sig?.aboveVwap15m && sig?.aboveEma50_4h) ||
        (sig?.aboveVwap15m && pos.unrealizedPnlPct <= -0.8) ||
        marketRallySqueeze ||
        banditShortCut);
    const structureKnown=Boolean(sig&&sig.hasCompleteHistory!==false);
    const governedShortReversal=structureKnown&&Boolean(sig?.aboveVwap15m)&&(Boolean(sig?.aboveEma50_4h)||marketRallySqueeze||pos.unrealizedPnlPct<=-0.8);
    const longCrashRisk = !isShort && regime === "DEFENSIVE_CASH" && pos.unrealizedPnlPct <= -2.0 &&
      (!params.balancedCandidates||(structureKnown&&!sig!.aboveEma50_4h&&!sig!.aboveVwap15m));

    if (shortSqueezeRisk && (!params.balancedCandidates||governedShortReversal)) {
      const reasonDetail = marketRallySqueeze
        ? `rally BTC +${btcChange24hPct.toFixed(1)} % / ${pos.symbol} +${(sig?.change24hPct ?? 0).toFixed(1)} %`
        : banditShortCut
        ? `bras Bandit BREAKDOWN_SHORT déficitaire + rebond BTC +${btcChange24hPct.toFixed(1)} %`
        : `régime ${regime}, P&L ${pos.unrealizedPnlPct.toFixed(2)} %${sig?.aboveVwap15m ? ", prix > VWAP 15m" : ""}`;
      decisions.push({
        action: "COVER",
        symbol: pos.symbol,
        allocation_pct: 0,
        conviction_0_100: 88,
        hypothesis: `Rebond / short squeeze détecté sur ${pos.symbol} (${pos.unrealizedPnlPct.toFixed(2)} %).`,
        if_confirmed: "Clôture immédiate du SHORT pour éviter de répéter les bêtises [BAD_SHORT].",
        invalidation: "Ré-entrée SHORT uniquement si le marché repasse baissier sous VWAP 15m et EMA50 4h.",
        quant_reason: `Protection anti-squeeze SHORT : ${reasonDetail}.`,
        news_factor: "Auto-apprentissage Bandit + garde anti-short squeeze.",
      });
    } else if (longCrashRisk) {
      decisions.push({
        action: "SELL",
        symbol: pos.symbol,
        allocation_pct: 0,
        conviction_0_100: 82,
        quant_reason: `Protection cash LONG : BTC ${btcChange24hPct.toFixed(1)} % en 24h.`,
        news_factor: "Moteur quantitatif adaptatif (protection drawdown).",
      });
    } else {
      const stopVal = (isShort ? sig?.chandelierShortStop4h : sig?.chandelierStop4h) ?? pos.stopLossUsd ?? 0;
      decisions.push({
        action: "HOLD",
        symbol: pos.symbol,
        allocation_pct: pos.weightPct,
        conviction_0_100: 72,
        hypothesis: isShort
          ? `${pos.symbol} maintenu sous EMA50 4h (surveillance anti-squeeze renforcée).`
          : `${pos.symbol} poursuit sa hausse au-dessus de son Chandelier Stop 4h.`,
        if_confirmed: isShort
          ? "À +10 % le stop descend au breakeven, puis verrouille +12 % de gain à +20 %."
          : "À +12 % le stop monte au breakeven, puis verrouille +15 % de gain à +25 %.",
        invalidation: `Clôture auto au stop suiveur ${pos.direction} à ${stopVal.toPrecision(5)} $.`,
        quant_reason: `Position ${pos.direction} maintenue dans ses bornes Chandelier 4h.`,
        news_factor: "Aucune invalidation détectée.",
      });
    }
  }
  return decisions;
}

export function buildDeterministicQuantDecision(params: QuantDecisionParams): AutonomousDecisionOutput {
  const { portfolio, regime, dispersionPct, btcChange24hPct, signals, mlModel } = params;
  const heldSyms = new Set(portfolio.positions.map((p) => p.symbol));
  const shortBleeding = isShortArmBleeding(mlModel);
  const longBleeding = isLongArmBleeding(mlModel);
  const longWinning = isLongArmWinning(mlModel);
  const decisions = buildPositionDecisions(params, shortBleeding);
  const banditArm = mlModel?.bandit?.arms.length ? mlModel.bandit.recommendedArm : null;
  const engine = banditArm ? `Quant + Bandit (${banditArm})` : "Règles quantitatives";
  const isQuietRange = dispersionPct < 2.2 && regime === "ATTACK_MODERATE";
  const minLongScore = isQuietRange ? (longWinning && btcChange24hPct >= 2.0 ? 50 : 54) : 58;

  const plannedClosures = decisions.filter((d) => d.action === "SELL" || d.action === "COVER").length;
  const slots = 5 - portfolio.positions.length + plannedClosures;
  if (slots > 0) {
    if (regime !== "DEFENSIVE_CASH") {
      const buys = signals
        .filter((s) => {
          if (heldSyms.has(s.symbol) || s.squeezeState === "LONG_CROWD_TRAP") return false;
          if (longBleeding) return s.action === "BUY_BREAKOUT" && s.explosiveScore >= 75;
          if (s.action === "BUY_BREAKOUT") return true;
          if (s.aboveEma50_4h && s.aboveVwap15m && s.squeezeState === "SHORT_SQUEEZE_FUEL") return true;
          if (s.aboveEma50_4h && s.aboveVwap15m && (s.idiosyncraticAlpha ?? 0) >= 0.85 && s.rvol1h >= 0.9) return true;
          if (s.aboveEma50_4h && s.aboveVwap15m && s.explosiveScore >= minLongScore) return true;
          return isQuietRange && s.aboveEma50_4h && s.rsi15m <= 38 && s.rvol1h >= 1.0 && s.explosiveScore >= 46;
        })
        .slice(0, slots);

      for (const b of buys) {
        const alloc = isQuietRange && b.action !== "BUY_BREAKOUT" ? 18 : 20;
        decisions.push({
          action: "BUY",
          symbol: b.symbol,
          allocation_pct: alloc,
          conviction_0_100: Math.min(92, Math.max(60, b.explosiveScore)),
          hypothesis: `${b.symbol} valide un signal LONG (${isQuietRange ? "VWAP/momentum" : "cassure 4h"}, score ${b.explosiveScore}/100).`,
          if_confirmed: "Montée du Chandelier Stop 4h puis breakeven automatique à +1.6R.",
          invalidation: `Stop suiveur 4h à ${b.chandelierStop4h.toPrecision(5)} $.`,
          quant_reason: b.reason,
          news_factor: engine,
        });
      }
    }

    const remainingSlots = params.balancedCandidates ? slots : slots - decisions.filter((d) => d.action === "BUY").length;
    // Anti-repeat-mistake gate: NEVER open new SHORTs on Spot-only EU venues or into a >= +1% BTC rally
    if (params.allowShort !== false && remainingSlots > 0 && btcChange24hPct < 1.0) {
      const shorts = signals
        .filter((s) => {
          if (heldSyms.has(s.symbol) || s.action !== "SHORT_BREAKDOWN" || s.aboveEma50_4h || s.aboveVwap15m || s.rsi15m < 24 || s.rsi15m > 55 || s.squeezeState === "SHORT_SQUEEZE_FUEL") return false;
          if (shortBleeding) {
            return s.action === "SHORT_BREAKDOWN" && s.shortScore >= 72 && btcChange24hPct <= -1.0;
          }
          return s.shortScore >= 62 && s.rvol1h >= 1.15;
        })
        .slice(0, remainingSlots);

      for (const sh of shorts) {
        const alloc = shortBleeding ? 15 : isQuietRange && sh.action !== "SHORT_BREAKDOWN" ? 18 : 20;
        decisions.push({
          action: "SHORT",
          symbol: sh.symbol,
          allocation_pct: alloc,
          conviction_0_100: Math.min(90, Math.max(60, sh.shortScore)),
          hypothesis: `${sh.symbol} sous EMA50 4h et VWAP 15m (score short ${sh.shortScore}/100).`,
          if_confirmed: "Descente du stop court vers breakeven à +10 %, puis verrouillage +12 % à +20 %.",
          invalidation: `Stop court 4h à ${sh.chandelierShortStop4h.toPrecision(5)} $ ou rebond > VWAP 15m.`,
          quant_reason: sh.reason,
          news_factor: engine,
        });
      }
    }
  }

  const firstBuy = decisions.find((d) => d.action === "BUY");
  const firstShort = decisions.find((d) => d.action === "SHORT");
  const firstSell = decisions.find((d) => d.action === "SELL" || d.action === "COVER");
  const oneLiner = firstBuy
    ? `Je passe LONG sur ${firstBuy.symbol} (${firstBuy.allocation_pct} %) sur signal 15m/4h validé, stop suiveur actif !`
    : firstShort
    ? `Tendance baissière confirmée : j'ouvre un SHORT 1× sur ${firstShort.symbol} (${firstShort.allocation_pct} %) avec garde anti-squeeze !`
    : firstSell
    ? `Je clôture ${firstSell.symbol} immédiatement (protection anti-squeeze / capital).`
    : `Aucune entrée proposée dans le régime ${regime}.`;

  return {
    mascot_one_liner: oneLiner,
    market_thesis: `Régime ${regime} (BTC ${btcChange24hPct >= 0 ? "+" : ""}${btcChange24hPct.toFixed(1)} %/24h, dispersion ${dispersionPct.toFixed(1)} %).`,
    sector_rotation_view: "Signaux 15 min, 1 h et 4 h filtrés par le volume, la VWAP et la tendance.",
    self_critique: shortBleeding
      ? "Auto-correction active : bras BREAKDOWN_SHORT déficitaire → nouveaux shorts strictement filtrés et couverture anti-squeeze accélérée."
      : mlModel?.promotionStatus === "ACTIVE"
        ? "Le modèle validé contribue au classement et aux contrôles d’entrée."
        : "Les règles quantitatives pilotent ce cycle. Le modèle apprend en observation.",
    regime_assessment: regime,
    decisions,
  };
}
export class QuantBrainStrategy implements ITradingBrainStrategy {
  readonly id = "QUANT";
  isAvailable(): boolean { return true; }
  async deliberate(ctx: BrainExecutionContext): Promise<{ output: AutonomousDecisionOutput; brainUsed: string }> {
    return {
      output: buildDeterministicQuantDecision({
        portfolio: ctx.portfolio, regime: ctx.regime, dispersionPct: ctx.dispersionPct,
        btcChange24hPct: ctx.btcChange24hPct, signals: ctx.signals, mlModel: ctx.mlModel,
      }),
      brainUsed: "QUANT_ADAPTATIF_ML",
    };
  }
}
