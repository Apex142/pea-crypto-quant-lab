import { AutonomousDecisionOutput } from "./brains/types";
import { PaperPortfolioProjection } from "../execution/paper-engine";
import { NewsShockAssessment } from "../news/shock-detector";
import { OnlineMlModelSummary } from "../quant/online-ml";

function simplifyGuardReason(raw: string): string {
  if (/\[Taille\]/i.test(raw)) return "taille admissible / limite de risque : " + raw.slice(0,180);
  if (/Garde Directionnel/i.test(raw)) return raw.slice(0,180);
  if (/Bouclier Chop/i.test(raw)) return "marché trop indécis (bouclier anti-frais Chop)";
  if (/BOUCLIER BLACK-SWAN|VIGILANCE CHOC/i.test(raw)) return "alerte choc/actu critique en cours";
  if (/Spread|Coût d'exécution|illiquide/i.test(raw)) return "frais ou spread trop élevés sur le carnet";
  if (/Garde Anti-Squeeze/i.test(raw)) return "risque de rebond violent contre un short";
  if (/Garde Bandit UCB1/i.test(raw)) return "historique récent défavorable pour cette stratégie (Bandit ML)";
  if (/Garde ML Actif/i.test(raw)) return "espérance de gain ML jugée insuffisante";
  if (/Hystérésis|Turnover/i.test(raw)) return "gain attendu trop faible pour payer les frais";
  if (/EMA50/i.test(raw)) return "tendance 4h pas encore alignée";
  if (/Cooldown/i.test(raw)) return "pause anti sur-trading (15 min)";
  if (/Circuit-Breaker/i.test(raw)) return "bouclier drawdown actif";
  if (/Secteur/i.test(raw)) return "limite de concentration sur ce secteur";
  return "filtre de sécurité actif";
}

/**
 * Post-Execution Plain-French Nova Narrator (<= 200 lines):
 * Runs STRICTLY AFTER orders & risk guards execute so Nova NEVER exaggerates or contradicts reality.
 * Explains in simple, clear French:
 *  1) What she wanted to do (intent across N scanned cryptos)
 *  2) What went well (orders filled, stops raised, gains protected)
 *  3) What went wrong or was blocked (losing position watched, guard veto, recent mistake avoided)
 */
export function buildPostExecutionNovaSummary(params: {
  universeScannedCount: number;
  deepScannedCount: number;
  aiOut: AutonomousDecisionOutput;
  actionsExecuted: string[];
  ordersExecuted: number;
  portfolio: PaperPortfolioProjection;
  blackSwanShock?: NewsShockAssessment;
  mlModel?: OnlineMlModelSummary;
  socialMoodLabel?: string;
}): string {
  const {
    universeScannedCount,
    deepScannedCount,
    aiOut,
    actionsExecuted,
    ordersExecuted,
    portfolio,
    blackSwanShock,
    mlModel,
    socialMoodLabel,
  } = params;

  const wantedTrades = aiOut.decisions.filter((d) => d.action === "BUY" || d.action === "SHORT" || d.action === "SELL" || d.action === "COVER");
  const blockedActions = actionsExecuted.filter((a) => /bloqu|refus|ignor|Hystérésis|Bouclier|Diversification|Cooldown|Circuit-Breaker/i.test(a));
  const executedMsgs = actionsExecuted.filter((a) => /\[SIMULATION\]/i.test(a));
  const stopMoves = actionsExecuted.filter((a) => /Stop .* verrouillé|sécurisé au breakeven|remonté|abaissé/i.test(a));

  const parts: string[] = [];

  // 1) What I wanted to do (simple & transparent)
  if (wantedTrades.length > 0) {
    const targets = wantedTrades
      .slice(0, 2)
      .map((d) => `${d.action === "BUY" ? "acheter" : d.action === "SHORT" ? "shorter" : "clôturer"} ${d.symbol}`)
      .join(" et ");
    parts.push(`Sur ${universeScannedCount} cryptos scannées (${deepScannedCount} en détail), j'ai voulu ${targets}.`);
  } else if (portfolio.positions.length > 0) {
    const held = portfolio.positions.map((p) => p.symbol).join(", ");
    parts.push(`J'ai vérifié ${universeScannedCount} cotations et analysé ${deepScannedCount} cryptos en détail. Je garde ${held}.`);
  } else {
    parts.push(`Sur ${universeScannedCount} cryptos scannées (${deepScannedCount} en détail), aucun signal assez propre : je garde le cash au chaud.`);
  }

  // 2) What actually happened / went well
  if (ordersExecuted > 0 && executedMsgs.length > 0) {
    const cleanExec = executedMsgs[0].replace(/^\[SIMULATION\]\s*/i, "");
    parts.push(`✅ Bien passé : ${cleanExec}`);
  } else if (stopMoves.length > 0) {
    parts.push(`✅ Bien passé : j'ai resserré un stop de protection pour sécuriser le capital.`);
  } else if (ordersExecuted === 0 && blockedActions.length > 0) {
    parts.push(`🛡️ Pourquoi 0 ordre : bloqué par sécurité (${simplifyGuardReason(blockedActions[0])}) pour éviter un piège.`);
  } else if (ordersExecuted === 0 && wantedTrades.length > 0) {
    parts.push(`ℹ️ Aucun ordre exécuté : la proposition n'a pas franchi tous les contrôles d'exécution. Consulte le journal des décisions.`);
  } else {
    parts.push("Aucun ordre proposé sur ce cycle.");
  }

  // 3) What went wrong / watchpoint (losing position, shock, social crowd mood, or learned mistake)
  if (blackSwanShock && blackSwanShock.severity !== "NONE") {
    parts.push(`⚠️ Alerte marché : ${blackSwanShock.triggers[0] ?? "choc détecté"} — protection renforcée.`);
  } else {
    const worstPos = [...portfolio.positions].sort((a, b) => a.unrealizedPnlPct - b.unrealizedPnlPct)[0];
    const bestPos = [...portfolio.positions].sort((a, b) => b.unrealizedPnlPct - a.unrealizedPnlPct)[0];
    if (worstPos && worstPos.unrealizedPnlPct <= -1.0) {
      parts.push(
        `⚠️ À surveiller : ${worstPos.symbol} recule de ${worstPos.unrealizedPnlPct.toFixed(1)} % (stop actif à ${worstPos.stopLossUsd?.toPrecision(4) ?? "auto"} $).`
      );
    } else if (bestPos && bestPos.unrealizedPnlPct >= 1.5) {
      parts.push(`📈 Point positif : ${bestPos.symbol} gagne +${bestPos.unrealizedPnlPct.toFixed(1)} % en direct.`);
    } else if (socialMoodLabel === "EUPHORIE_CROWD") {
      parts.push(`🗣️ Réseaux en euphorie FOMO : je réduis les tailles pour ne pas acheter un sommet.`);
    } else if (socialMoodLabel === "PANIQUE_EXTREME") {
      parts.push(`🗣️ Panique sur les réseaux : je reste discipliné et guette les rebonds propres.`);
    } else if (mlModel?.promotionStatus === "ACTIVE" && mlModel.recentMistakes.length > 0 && portfolio.totalEquityUsd < portfolio.initialVirtualEquityUsd) {
      const diffPct = (((portfolio.totalEquityUsd - portfolio.initialVirtualEquityUsd) / portfolio.initialVirtualEquityUsd) * 100).toFixed(1);
      parts.push(`🧠 Leçon active : capital à ${portfolio.totalEquityUsd.toFixed(2)} $ (${diffPct} %), j'évite les anciennes erreurs mémorisées par le ML.`);
    }
  }

  return parts.join(" ");
}
