import { withPeaRoute } from "@/lib/db/pea-state";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb, withImmediateTransaction } from "@/lib/db/client";
import { getPortfolioProjection, recordDeposit } from "@/lib/db/ledger";
import { getLatestPrice, getPriceSeries } from "@/lib/data/market";
import {
  computeManifestSha256,
  computeMonthlyPlan,
  evaluateRegimeSeries,
  GlidepathTier,
  resolveIrreversibleTier,
} from "@/lib/strategy/v6-engine";
import { eurToMicro } from "@/lib/money";
import { verifyMutationRequest } from "@/lib/security/api-auth";

const PlanInputSchema = z.object({
  depositEur: z.number().min(0).max(150000),
  decisionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  isWpeaBoursoMarketsFree: z.boolean().optional(),
  strategyProfile: z.enum(["SERENITE", "EQUILIBRE", "DYNAMIQUE"]).optional(),
  riskAcknowledged: z.boolean().optional(),
});

async function POSTHandler(req: NextRequest) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const body = PlanInputSchema.parse(await req.json());
    const chosenProfile = body.strategyProfile;
    if (chosenProfile && chosenProfile !== "SERENITE" && !body.riskAcknowledged) {
      return NextResponse.json(
        {
          error:
            "Confirme d'abord l'acceptation du risque de baisse temporaire (-36 % à -38 %) avant d'activer un profil avec levier CL2.",
        },
        { status: 400 }
      );
    }
    const db = getDb();
    const today = body.decisionDate ?? new Date().toISOString().slice(0, 10);
    const monthKey = today.slice(0, 7);
    const cycleKey = `${monthKey}-MONTHLY`;

    const cfgMap = new Map(
      (db.prepare("SELECT key, value FROM protocol_config").all() as Array<{ key: string; value: string }>).map(
        (r) => [r.key, r.value]
      )
    );

    const phase0Passed = cfgMap.get("phase0_gate_passed") === "1";
    const currentTier = (cfgMap.get("glidepath_tier") as GlidepathTier) || "A";
    const minOrderMicro = Number(cfgMap.get("min_etf_order_micro") ?? eurToMicro(200));

    const signalSeries = getPriceSeries(db, "ESE.PA", 500);
    const regimeEval = evaluateRegimeSeries(signalSeries.map((s) => s.close));
    // Strictly respect Fail-Safe RED when history < 200 sessions (never override to GREEN!)
    const effectiveRegime = regimeEval.regime;

    const wpeaClose = getLatestPrice(db, "WPEA.PA")?.close ?? 6.71;
    const cl2Close = getLatestPrice(db, "CL2.PA")?.close ?? 28.6;
    const wpeaLimitMicro = eurToMicro(Number((wpeaClose * 1.001).toFixed(4)));
    const cl2LimitMicro = eurToMicro(Number((cl2Close * 1.001).toFixed(4)));

    const depositMicro = eurToMicro(body.depositEur);
    const depositReqId = `DEPOSIT_${cycleKey}_${depositMicro}`;

    // Check whether this exact deposit already exists before recording (prevents double-counting deposit_micro!)
    let depositNewlyCreated = false;
    if (depositMicro > 0) {
      const alreadyRecorded = db
        .prepare("SELECT id FROM ledger_entries WHERE client_request_id = ?")
        .get(depositReqId);
      if (!alreadyRecorded) {
        recordDeposit(db, {
          clientRequestId: depositReqId,
          amountMicro: depositMicro,
          tradeDate: today,
          pocket: effectiveRegime === "RED" ? "TACTICAL" : "CORE",
          description: `Versement mensuel PEA (${monthKey}) : ${body.depositEur.toFixed(2)} €`,
        });
        depositNewlyCreated = true;
      }
    }

    const proj = getPortfolioProjection(db);
    const newTier = resolveIrreversibleTier({
      currentTier,
      cumulativeDepositsEur: proj.totalDepositsMicro / 1e6,
      consecutiveMonthEndsAbove10k: 0,
      consecutiveMonthEndsAbove30k: 0,
    });

    const wpeaPos = proj.positions
      .filter((p) => p.isin === "IE0002XZSHO1")
      .reduce((acc, p) => acc + p.qty * eurToMicro(wpeaClose), 0);
    const cl2Pos = proj.positions
      .filter((p) => p.isin === "FR0010755611")
      .reduce((acc, p) => acc + p.qty * eurToMicro(cl2Close), 0);
    const legacyPos = proj.positions
      .filter((p) => p.pocket === "LEGACY")
      .reduce((acc, p) => acc + p.bookValueMicro, 0);

    // Never hide a negative pocket balance via Math.max(0, a) + Math.max(0, b)
    const netSettledCash = Math.max(0, proj.cashCoreSettledMicro + proj.cashTacticalSettledMicro);
    const cashCoreFreeMicro = Math.max(0, Math.min(netSettledCash, proj.cashCoreSettledMicro));
    const cashTacticalFreeMicro = Math.max(0, netSettledCash - cashCoreFreeMicro);

    const plan = computeMonthlyPlan({
      tier: newTier,
      regime: effectiveRegime,
      phase0GatePassed: phase0Passed,
      depositMicro: 0, // Already credited into cashCoreSettled/cashTacticalSettled above!
      cashCoreFreeMicro,
      cashTacticalFreeMicro,
      wpeaValueMicro: wpeaPos,
      cl2ValueMicro: cl2Pos,
      legacyValueMicro: legacyPos,
      wpeaLimitPriceMicro: wpeaLimitMicro,
      cl2LimitPriceMicro: cl2LimitMicro,
      minOrderMicro,
      isWpeaBoursoMarketsFree: body.isWpeaBoursoMarketsFree ?? false,
      strategyProfile: chosenProfile,
    });

    const manifestHash = computeManifestSha256({
      protocol: "V6.5",
      strategyProfile: chosenProfile ?? "PROTOCOL_V6",
      cycleKey,
      tier: newTier,
      regime: effectiveRegime,
      phase0Passed,
      depositMicro,
      wpeaLimitMicro,
      cl2LimitMicro,
    });

    const now = new Date().toISOString();
    const result = withImmediateTransaction(db, () => {
      db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'glidepath_tier'").run(
        newTier,
        now
      );
      db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'regime_state'").run(
        effectiveRegime,
        now
      );

      // Idempotent monthly cycle check
      const existingCycle = db
        .prepare("SELECT id FROM decision_cycles WHERE cycle_key = ?")
        .get(cycleKey) as { id: number } | undefined;

      let cycleId: number;
      if (existingCycle) {
        cycleId = existingCycle.id;
        db.prepare(
          `UPDATE decision_cycles
           SET deposit_micro = deposit_micro + ?, regime_state = ?, glidepath_tier = ?,
               signal_ratio = ?, sma200_value = ?, rv20_value = ?, verdict_label = ?, summary = ?, manifest_hash = ?
           WHERE id = ?`
        ).run(
          depositNewlyCreated ? depositMicro : 0,
          effectiveRegime,
          newTier,
          regimeEval.ratio,
          regimeEval.sma200,
          regimeEval.rv20Annualized,
          plan.verdictLabel,
          plan.summary,
          manifestHash,
          cycleId
        );
        // Cancel previous unexecuted PROPOSED orders for this cycle before inserting refreshed plan (prevents duplicate open orders!)
        db.prepare(
          `UPDATE proposed_orders
           SET status = 'CANCELLED', skip_reason = 'Remplacé par nouveau calcul de plan mensuel', updated_at = ?
           WHERE decision_cycle_id = ? AND status = 'PROPOSED' AND filled_qty = 0`
        ).run(now, cycleId);
      } else {
        const cRes = db
          .prepare(
            `INSERT INTO decision_cycles
             (cycle_key, cycle_type, decision_date, deposit_micro, regime_state, glidepath_tier,
              signal_ratio, sma200_value, rv20_value, phase0_gate_passed, manifest_hash, verdict_label, summary, created_at)
             VALUES (?, 'MONTHLY', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            cycleKey,
            today,
            depositMicro,
            effectiveRegime,
            newTier,
            regimeEval.ratio,
            regimeEval.sma200,
            regimeEval.rv20Annualized,
            phase0Passed ? 1 : 0,
            manifestHash,
            plan.verdictLabel,
            plan.summary,
            now
          );
        cycleId = Number(cRes.lastInsertRowid);

        // Age existing ACTIVE dated lots by 1 canonical monthly date (idempotent: only on new cycle!)
        db.prepare(
          `UPDATE dated_lots
           SET months_elapsed = months_elapsed + 1,
               status = CASE WHEN months_elapsed + 1 >= 3 THEN 'MATURED' ELSE 'ACTIVE' END,
               updated_at = ?
           WHERE status = 'ACTIVE'`
        ).run(now);
      }

      // Insert proposed orders with UNIQUE(decision_cycle_id, leg_index)
      const insOrd = db.prepare(
        `INSERT OR IGNORE INTO proposed_orders
         (decision_cycle_id, leg_index, action, isin, ticker, pocket, proposed_qty, filled_qty,
          limit_price_micro, estimated_fee_micro, status, is_mandatory_risk_exit, execution_window, rationale, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'PROPOSED', 0, '15:45-17:15 Europe/Paris (CET/CEST)', ?, ?, ?)`
      );

      const existingCount = (
        db.prepare("SELECT COUNT(*) AS c FROM proposed_orders WHERE decision_cycle_id = ?").get(cycleId) as {
          c: number;
        }
      ).c;

      plan.orders.forEach((o, idx) => {
        insOrd.run(
          cycleId,
          existingCount + idx,
          o.action,
          o.isin,
          o.ticker,
          o.pocket,
          o.qty,
          o.limitPriceMicro,
          o.estimatedFeeMicro,
          o.rationale,
          now,
          now
        );
      });

      // Create dated lot if RED and tactical deposit > 0
      if (effectiveRegime === "RED" && plan.createDatedLotMicro > 0) {
        db.prepare(
          `INSERT OR IGNORE INTO dated_lots
           (decision_cycle_id, created_month, initial_micro, remaining_micro, months_elapsed, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 'ACTIVE', ?, ?)`
        ).run(cycleId, monthKey, plan.createDatedLotMicro, plan.createDatedLotMicro, now, now);
      }

      return { cycleId, cycleKey, plan };
    });

    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur calcul plan mensuel" },
      { status: 400 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
