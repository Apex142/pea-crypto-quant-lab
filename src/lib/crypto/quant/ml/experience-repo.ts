import Database from "better-sqlite3";
import { withCryptoTransaction } from "../../db/client";
import { DIRECTIONAL_HURDLE_PCT, MlFeatureVector } from "./types";
import { clip, safeNum } from "./features";

export interface EvaluatedExperienceRow {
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
}

/** Persist decision observations with point-in-time features and position direction. */
export function recordMlExperience(
  db: Database.Database,
  params: {
    assetKey: string;
    symbol: string;
    decisionAction: "BUY" | "SELL" | "SHORT" | "COVER" | "HOLD" | "SKIP" | "SHADOW_BLOCKED_LONG" | "SHADOW_BLOCKED_SHORT";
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
  const insert = () => {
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
  };
  if (db.inTransaction) insert();
  else withCryptoTransaction(db, insert);
}

function scoreOutcomeAndMistake(
  action: string,
  holdDir: "LONG" | "SHORT",
  symbol: string,
  retPct: number
): { outcome: number | null; mistakeType: string; lesson: string } {
  if (action === "SHADOW_BLOCKED_SHORT" || action === "SHADOW_BLOCKED_LONG") {
    const hypNet = (action === "SHADOW_BLOCKED_SHORT" ? -retPct : retPct) - DIRECTIONAL_HURDLE_PCT;
    return {
      outcome: null,
      mistakeType: "NONE",
      lesson:
        hypNet < 0
          ? `[SHADOW_SAVED] Garde-fou validé sur ${symbol} (${action}) : perte évitée ${hypNet.toFixed(2)} %.`
          : `[SHADOW_OBSERVED] Signal bloqué sur ${symbol} (${action}) aurait fait +${hypNet.toFixed(2)} %.`,
    };
  }
  let outcome = 1;
  let mistakeType = "NONE";
  let lesson = `Décision ${action} cohérente (${retPct >= 0 ? "+" : ""}${retPct.toFixed(2)} %).`;

  if (action === "BUY" || (action === "HOLD" && holdDir === "LONG")) {
    if (retPct <= -1.2) {
      outcome = 0;
      mistakeType = "BAD_BUY";
      lesson = `Bêtise LONG (${action}) sur ${symbol} : chute de ${retPct.toFixed(2)} % après signal.`;
    } else if (retPct < DIRECTIONAL_HURDLE_PCT) {
      outcome = 0;
      lesson = `LONG neutre/frais sur ${symbol} (${retPct.toFixed(2)} %).`;
    }
  } else if (action === "SHORT" || (action === "HOLD" && holdDir === "SHORT")) {
    if (retPct >= 1.2) {
      outcome = 0;
      mistakeType = "BAD_SHORT";
      lesson = `Bêtise SHORT (${action}) sur ${symbol} : rebond de +${retPct.toFixed(2)} % contre la position.`;
    } else if (retPct > -DIRECTIONAL_HURDLE_PCT) {
      outcome = 0;
      lesson = `SHORT neutre/frais sur ${symbol} (${retPct.toFixed(2)} %).`;
    } else {
      lesson = `SHORT gagnant sur ${symbol} : baisse de ${retPct.toFixed(2)} % capturée.`;
    }
  } else if (action === "SELL" && retPct >= 3.0) {
    outcome = 0;
    mistakeType = "PREMATURE_SELL";
    lesson = `Vente LONG trop tôt sur ${symbol} : le prix a continué de monter de +${retPct.toFixed(2)} %.`;
  } else if (action === "COVER" && retPct <= -3.0) {
    outcome = 0;
    mistakeType = "PREMATURE_COVER";
    lesson = `Clôture SHORT trop tôt sur ${symbol} : le prix a encore chuté de ${retPct.toFixed(2)} %.`;
  } else if (action === "SKIP") {
    if (retPct >= 3.5) {
      outcome = 0;
      mistakeType = "MISSED_PUMP";
      lesson = `Opportunité LONG ratée sur ${symbol} : +${retPct.toFixed(2)} % ignoré.`;
    } else if (retPct <= -3.5) {
      outcome = 0;
      mistakeType = "MISSED_SHORT";
      lesson = `Opportunité SHORT ratée sur ${symbol} : chute de ${retPct.toFixed(2)} % ignorée.`;
    }
  }
  return { outcome, mistakeType, lesson };
}

/** Evaluates legacy observations that lack an intraday replay plan. */
export function evaluateMaturedMlExperiences(db: Database.Database, minAgeMinutes = 60): number {
  const cutoff = new Date(Date.now() - minAgeMinutes * 60_000).toISOString();
  const pending = db
    .prepare(
      `SELECT e.id, e.asset_key, e.symbol, e.decision_action, e.entry_price_usd, e.features_json, e.created_at, a.last_price_usd, a.updated_at AS quote_at
       FROM paper_ml_experiences e
       JOIN crypto_assets a ON a.asset_key = e.asset_key
       WHERE e.evaluated_at IS NULL AND e.created_at <= ? AND a.last_price_usd IS NOT NULL AND a.last_price_usd > 0
       AND CASE WHEN json_valid(e.features_json) THEN json_type(e.features_json, '$._replayPlan') IS NULL ELSE 1 END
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
    created_at: string;
    quote_at: string;
  }>;

  if (!pending.length) return 0;

  const openDirs = new Map<string, "LONG" | "SHORT">();
  try {
    const posRows = db
      .prepare("SELECT asset_key, direction FROM paper_positions WHERE qty_atomic != '0'")
      .all() as Array<{ asset_key: string; direction: string }>;
    for (const p of posRows) {
      openDirs.set(p.asset_key, p.direction === "SHORT" ? "SHORT" : "LONG");
    }
  } catch { /* ignore if table absent in isolated unit test DB */ }

  const now = new Date().toISOString();
  const upd = db.prepare(
    `UPDATE paper_ml_experiences
     SET evaluated_at = ?, realized_price_usd = ?, realized_return_pct = ?, outcome_label = ?, mistake_type = ?, lesson_note = ?
     , features_json = ? WHERE id = ?`
  );

  let evaluated = 0;
  withCryptoTransaction(db, () => {
    for (const row of pending) {
      const retPct = ((row.last_price_usd - row.entry_price_usd) / row.entry_price_usd) * 100;
      let parsedDir: "LONG" | "SHORT" | null = null;
      let shadowBlocked: "LONG" | "SHORT" | null = null;
      try {
        const f = JSON.parse(row.features_json) as { _positionDirection?: string; _shadowBlockedSide?: string };
        if (f._positionDirection === "SHORT" || f._positionDirection === "LONG") parsedDir = f._positionDirection;
        if (f._shadowBlockedSide === "SHORT" || f._shadowBlockedSide === "LONG") shadowBlocked = f._shadowBlockedSide;
      } catch { /* ignore */ }
      const holdDir: "LONG" | "SHORT" = parsedDir ?? openDirs.get(row.asset_key) ?? "LONG";
      const effectiveAction = shadowBlocked ? `SHADOW_BLOCKED_${shadowBlocked}` : row.decision_action;
      const { outcome, mistakeType, lesson } = scoreOutcomeAndMistake(effectiveAction, holdDir, row.symbol, retPct);
      const ageMin = (Date.parse(now) - Date.parse(row.created_at)) / 60_000;
      const quoteAgeMin = (Date.parse(now) - Date.parse(row.quote_at)) / 60_000;
      let metadata: Record<string, unknown> = {};
      try { metadata = JSON.parse(row.features_json); } catch { /* malformed sample is ineligible */ }
      metadata._labelHorizonMinutes = Number(ageMin.toFixed(3));
      metadata._labelEligible = Number.isFinite(ageMin) && ageMin >= minAgeMinutes && ageMin <= minAgeMinutes + 30 &&
        Number.isFinite(quoteAgeMin) && quoteAgeMin >= -1 && quoteAgeMin <= 5 && row.entry_price_usd > 0;
      upd.run(now, row.last_price_usd, Number(retPct.toFixed(3)), outcome, mistakeType, lesson, JSON.stringify(metadata), row.id);
      evaluated++;
    }
  });
  return evaluated;
}
export function loadRecentEvaluatedExperiences(db: Database.Database, limit = 600): { totalRecorded: number; evalRows: EvaluatedExperienceRow[] } {
  const totalRow = db.prepare("SELECT COUNT(*) AS c FROM paper_ml_experiences").get() as { c: number };
  const desc = db.prepare(
    `SELECT id, symbol, decision_action, features_json, outcome_label, mistake_type, realized_return_pct, lesson_note, created_at, evaluated_at
     FROM paper_ml_experiences WHERE evaluated_at IS NOT NULL AND realized_return_pct IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(limit) as EvaluatedExperienceRow[];
  return { totalRecorded: totalRow?.c ?? 0, evalRows: desc.reverse() };
}
