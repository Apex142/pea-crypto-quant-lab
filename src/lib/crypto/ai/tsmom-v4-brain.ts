import type Database from "better-sqlite3";
import type { PaperPortfolioProjection } from "../execution/paper-engine";
import {
  computeTsmomTargetAllocation,
  TSMOM_POLICY_PROFILES,
  type TsmomPolicyProfileId,
} from "../quant/tsmom-live-policy";
import type { AutonomousDecisionOutput } from "./brains/types";

/**
 * Live V4 Parity Brain (<= 90 lines):
 * Calls the EXACT same `computeTsmomTargetAllocation` function validated in `tsmom-parity-backtest.ts`
 * on strictly closed daily bars stored in `crypto_bars` (interval = '1d').
 * Guarantees 100% deterministic Research <-> Live parity (Spot-only OKX Europe USDC).
 */
export function buildTsmomV4ParityDecision(params: {
  db: Database.Database;
  portfolio: PaperPortfolioProjection;
  eligibleSymbols: ReadonlySet<string>;
  profileId?: TsmomPolicyProfileId;
  laggedUnscaledAnnVol?: number;
}): { output: AutonomousDecisionOutput; brainUsed: string } {
  const profileId = params.profileId ?? "PRUDENT_14";
  const profile = TSMOM_POLICY_PROFILES[profileId];

  const rows = params.db
    .prepare(
      `SELECT a.symbol, b.close
       FROM crypto_bars b
       JOIN crypto_assets a ON a.asset_key = b.asset_key
       WHERE b.interval = '1d' AND b.close > 0
       ORDER BY a.symbol ASC, b.open_time ASC`
    )
    .all() as Array<{ symbol: string; close: number }>;

  const closesBySym = new Map<string, number[]>();
  for (const r of rows) {
    const sym = r.symbol.toUpperCase();
    if (!params.eligibleSymbols.has(sym)) continue;
    const arr = closesBySym.get(sym) ?? [];
    arr.push(r.close);
    closesBySym.set(sym, arr);
  }

  const currentWeights = new Map<string, number>();
  for (const pos of params.portfolio.positions) {
    if (pos.direction === "LONG" && pos.weightPct > 0) {
      currentWeights.set(pos.symbol.toUpperCase(), pos.weightPct / 100);
    }
  }

  const step = computeTsmomTargetAllocation({
    profile,
    closesBySym,
    currentWeights,
    laggedUnscaledAnnVol: params.laggedUnscaledAnnVol ?? 0.22,
    equityUsd: params.portfolio.totalEquityUsd,
    minOrderUsd: 5,
  });

  const decisions: AutonomousDecisionOutput["decisions"] = step.decisions.map((d) => ({
    action: d.action,
    symbol: d.symbol,
    allocation_pct: Number((d.targetWeight * 100).toFixed(2)),
    conviction_0_100: Math.min(95, Math.max(55, Math.round(55 + d.forecast * 40))),
    hypothesis: d.reason,
    if_confirmed: "Conservation tant que le signal TSMOM reste positif dans la bande anti-frais de Carver.",
    invalidation: "Sortie automatique vers cash si TSMOM repasse sous le seuil ou au stop suiveur 4h.",
    quant_reason: d.reason,
    news_factor: `Parité V4 ${profile.id} (OKX Europe Spot USDC)`,
  }));

  const buys = decisions.filter((d) => d.action === "BUY").map((d) => d.symbol);
  const sells = decisions.filter((d) => d.action === "SELL").map((d) => d.symbol);
  const oneLiner = buys.length
    ? `TSMOM V4 (${profile.id}) : achat ${buys.join(", ")} (exposition cible ${(step.totalTargetExposure * 100).toFixed(0)} %).`
    : sells.length
    ? `TSMOM V4 (${profile.id}) : retour cash sur ${sells.join(", ")} (fin de tendance).`
    : `TSMOM V4 (${profile.id}) : portefeuille aligné (${(step.totalTargetExposure * 100).toFixed(0)} % investi, 0 frais inutiles).`;

  return {
    brainUsed: `QUANT_TSMOM_V4_${profile.id}`,
    output: {
      mascot_one_liner: oneLiner,
      market_thesis: `Moteur V4 Parité Recherche ↔ Live (${profile.label}) — exposition cible ${(step.totalTargetExposure * 100).toFixed(1)} %, volScalar ${step.volScalar}×.`,
      sector_rotation_view: "Sélection multi-vitesse [10/30/60j] avec hystérésis de rang et tampon de Carver.",
      self_critique: "Stratégie causale identique au validateur multi-années OKX Europe Spot (zéro look-ahead).",
      regime_assessment: step.totalTargetExposure > 0.4 ? "ATTACK_MODERATE" : "DEFENSIVE_CASH",
      decisions,
    },
  };
}
