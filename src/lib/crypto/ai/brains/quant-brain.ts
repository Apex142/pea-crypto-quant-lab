import { PaperPortfolioProjection } from "../../execution/paper-engine";
import { IntradayBreakoutSignal } from "../../execution/live-autopilot";
import { OnlineMlModelSummary } from "../../quant/online-ml";
import { AutonomousDecisionOutput, BrainExecutionContext, ITradingBrainStrategy } from "./types";

export interface QuantDecisionParams {
  portfolio: PaperPortfolioProjection;
  regime: "ATTACK_HIGH_DISPERSION" | "ATTACK_MODERATE" | "DEFENSIVE_CASH";
  dispersionPct: number;
  btcChange24hPct: number;
  signals: IntradayBreakoutSignal[];
  mlModel?: OnlineMlModelSummary;
}

function buildPositionDecisions(params: QuantDecisionParams): AutonomousDecisionOutput["decisions"] {
  const { portfolio, regime, btcChange24hPct, signals } = params;
  const decisions: AutonomousDecisionOutput["decisions"] = [];

  for (const pos of portfolio.positions) {
    const sig = signals.find((s) => s.symbol === pos.symbol);
    const isShort = pos.direction === "SHORT";
    const shortSqueezeRisk =
      isShort &&
      ((regime !== "DEFENSIVE_CASH" && pos.unrealizedPnlPct <= -1.2) ||
        (sig?.aboveVwap15m && sig?.aboveEma50_4h) ||
        (sig?.aboveVwap15m && pos.unrealizedPnlPct <= -0.8));
    const longCrashRisk = !isShort && regime === "DEFENSIVE_CASH" && pos.unrealizedPnlPct <= -2.0;

    if (shortSqueezeRisk) {
      decisions.push({
        action: "COVER",
        symbol: pos.symbol,
        allocation_pct: 0,
        conviction_0_100: 85,
        hypothesis: `Rebond technique / short squeeze en cours sur ${pos.symbol} (${pos.unrealizedPnlPct.toFixed(2)} %).`,
        if_confirmed: "Clôture immédiate du SHORT pour préserver le capital et éviter un squeeze violent.",
        invalidation: "Ré-entrée SHORT uniquement si le prix recasse sous VWAP 15m et EMA50 4h.",
        quant_reason: `Protection anti-squeeze SHORT : régime ${regime}, P&L ${pos.unrealizedPnlPct.toFixed(2)} %${sig?.aboveVwap15m ? ", prix au-dessus VWAP 15m" : ""}.`,
        news_factor: "Moteur quantitatif adaptatif (protection anti-short squeeze).",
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
          ? `${pos.symbol} devrait poursuivre sa baisse tant qu'il reste sous son EMA50 4h et son stop court.`
          : `${pos.symbol} devrait poursuivre sa hausse tant qu'il tient au-dessus de son Chandelier Stop 4h.`,
        if_confirmed: isShort
          ? "À +10 % le stop descend au breakeven, puis verrouille +12 % de gain à +20 %."
          : "À +12 % le stop monte au breakeven, puis verrouille +15 % de gain à +25 %.",
        invalidation: `Clôture automatique si le prix touche le stop suiveur ${pos.direction} à ${stopVal.toPrecision(5)} $.`,
        quant_reason: `Position ${pos.direction} maintenue au-dessus/sous son Chandelier Stop 4h.`,
        news_factor: "Aucune invalidation détectée.",
      });
    }
  }
  return decisions;
}

export function buildDeterministicQuantDecision(params: QuantDecisionParams): AutonomousDecisionOutput {
  const { portfolio, regime, dispersionPct, btcChange24hPct, signals, mlModel } = params;
  const heldSyms = new Set(portfolio.positions.map((p) => p.symbol));
  const decisions = buildPositionDecisions(params);
  const banditArm = mlModel?.bandit?.recommendedArm ?? "MOMENTUM_LONG";
  const isQuietRange = dispersionPct < 2.2 && regime === "ATTACK_MODERATE";

  if (portfolio.positions.length < 3) {
    const slots = 3 - portfolio.positions.length;
    if (regime !== "DEFENSIVE_CASH") {
      // Standard breakout/momentum OR tactical VWAP/RSI pullback in quiet range markets
      const buys = signals
        .filter((s) => {
          if (heldSyms.has(s.symbol)) return false;
          if (s.action === "BUY_BREAKOUT") return true;
          if (s.aboveEma50_4h && s.aboveVwap15m && s.explosiveScore >= (isQuietRange ? 54 : 58)) return true;
          if (isQuietRange && s.aboveEma50_4h && s.rsi15m <= 38 && s.rvol1h >= 1.0 && s.explosiveScore >= 46) {
            return true;
          }
          return false;
        })
        .slice(0, slots);

      for (const b of buys) {
        const alloc = isQuietRange && b.action !== "BUY_BREAKOUT" ? 22 : 30;
        decisions.push({
          action: "BUY",
          symbol: b.symbol,
          allocation_pct: alloc,
          conviction_0_100: Math.min(92, Math.max(60, b.explosiveScore)),
          hypothesis: `${b.symbol} montre un setup LONG (${isQuietRange ? "pullback/VWAP" : "cassure 4h"}, score ${b.explosiveScore}/100, bras bandit ${banditArm}).`,
          if_confirmed: "Montée du Chandelier Stop 4h puis breakeven automatique à +12 %.",
          invalidation: `Stop suiveur 4h à ${b.chandelierStop4h.toPrecision(5)} $.`,
          quant_reason: b.reason,
          news_factor: `Moteur quantitatif + Bandit (${banditArm}).`,
        });
      }
    }

    const remainingSlots = 3 - portfolio.positions.length - decisions.filter((d) => d.action === "BUY").length;
    if (remainingSlots > 0) {
      const shorts = signals
        .filter((s) => {
          if (heldSyms.has(s.symbol)) return false;
          if (s.action === "SHORT_BREAKDOWN") return true;
          if (!s.aboveEma50_4h && !s.aboveVwap15m && s.shortScore >= (isQuietRange ? 56 : 60)) return true;
          return false;
        })
        .slice(0, remainingSlots);

      for (const sh of shorts) {
        const alloc = isQuietRange && sh.action !== "SHORT_BREAKDOWN" ? 20 : 28;
        decisions.push({
          action: "SHORT",
          symbol: sh.symbol,
          allocation_pct: alloc,
          conviction_0_100: Math.min(90, Math.max(60, sh.shortScore)),
          hypothesis: `${sh.symbol} sous EMA50 4h & VWAP 15m (score short ${sh.shortScore}/100, bras bandit ${banditArm}).`,
          if_confirmed: "Descente du stop court vers breakeven à +10 %, puis verrouillage +12 % à +20 %.",
          invalidation: `Stop court 4h à ${sh.chandelierShortStop4h.toPrecision(5)} $ ou rebond au-dessus VWAP 15m.`,
          quant_reason: sh.reason,
          news_factor: `Moteur quantitatif SHORT 1× + Bandit (${banditArm}).`,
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
    ? `Tendance baissière nette : j'ouvre un SHORT 1× sur ${firstShort.symbol} (${firstShort.allocation_pct} %) avec garde anti-squeeze !`
    : firstSell
    ? `Je clôture ${firstSell.symbol} immédiatement pour sécuriser ton capital.`
    : `Marché calme (dispersion ${dispersionPct.toFixed(1)} %), bras ${banditArm} en veille sur les niveaux VWAP/4h.`;

  return {
    mascot_one_liner: oneLiner,
    market_thesis: `Régime ${regime} (BTC ${btcChange24hPct >= 0 ? "+" : ""}${btcChange24hPct.toFixed(1)} %/24h, dispersion ${dispersionPct.toFixed(1)} %, bras Bandit ${banditArm}).`,
    sector_rotation_view: "Sélection des leaders 15m/1h/4h filtrés par RVOL, VWAP, EMA50 4h et probabilités Online ML.",
    self_critique: "Mode quantitatif adaptatif actif (Online ML + Bandit contextuel + stops mécaniques).",
    regime_assessment: regime,
    decisions,
  };
}

export class QuantBrainStrategy implements ITradingBrainStrategy {
  readonly id = "QUANT";

  isAvailable(): boolean {
    return true;
  }

  async deliberate(ctx: BrainExecutionContext): Promise<{ output: AutonomousDecisionOutput; brainUsed: string }> {
    return {
      output: buildDeterministicQuantDecision({
        portfolio: ctx.portfolio,
        regime: ctx.regime,
        dispersionPct: ctx.dispersionPct,
        btcChange24hPct: ctx.btcChange24hPct,
        signals: ctx.signals,
        mlModel: ctx.mlModel,
      }),
      brainUsed: "QUANT_ADAPTATIF_ML",
    };
  }
}
