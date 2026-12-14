import { withPeaRoute } from "@/lib/db/pea-state";
import { NextResponse } from "next/server";
import { getDb, withImmediateTransaction } from "@/lib/db/client";
import { loadAlignedBacktestBars } from "@/lib/data/market";
import { runPhase0Backtest } from "@/lib/strategy/backtest";
import { computeManifestSha256 } from "@/lib/strategy/v6-engine";
import { verifyMutationRequest } from "@/lib/security/api-auth";

async function POSTHandler(req: Request) {
  try {
    const auth = verifyMutationRequest(req);
    if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status ?? 403 });

    const db = getDb();
    const { bars, sourceNote, isSyntheticFallback } = await loadAlignedBacktestBars(db);
    const report = runPhase0Backtest(bars);
    const effectiveGatePassed = !isSyntheticFallback && report.gatePassed;
    const effectiveRv20Promoted = !isSyntheticFallback && report.rv20Promoted;

    const manifestHash = computeManifestSha256({
      protocol: "V6.2",
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
      totalDays: report.totalDays,
      gatePassed: effectiveGatePassed,
      rv20Promoted: effectiveRv20Promoted,
      isSyntheticFallback,
    });

    const now = new Date().toISOString();
    withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO backtest_runs (manifest_hash, gate_passed, rv20_promoted, summary_json, curves_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        manifestHash,
        effectiveGatePassed ? 1 : 0,
        effectiveRv20Promoted ? 1 : 0,
        JSON.stringify({ ...report, gatePassed: effectiveGatePassed, rv20Promoted: effectiveRv20Promoted, sourceNote, isSyntheticFallback }),
        JSON.stringify({
          wpea1x: report.portfolios.wpea1x.equityCurve,
          staticGlidepath: report.portfolios.staticGlidepath.equityCurve,
          smaRedDefensive: report.portfolios.smaRedDefensive.equityCurve,
          smaRedWpea100: report.portfolios.smaRedWpea100.equityCurve,
          smaPlusRv20: report.portfolios.smaPlusRv20.equityCurve,
          lqqShadow: report.portfolios.lqqShadow.equityCurve,
        }),
        now
      );

      if (!isSyntheticFallback) {
        db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'phase0_gate_passed'").run(
          effectiveGatePassed ? "1" : "0",
          now
        );
        db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'rv20_promoted'").run(
          effectiveRv20Promoted ? "1" : "0",
          now
        );
        db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'manifest_hash'").run(
          manifestHash,
          now
        );
      }
    });

    return NextResponse.json({
      ...report,
      gatePassed: effectiveGatePassed,
      rv20Promoted: effectiveRv20Promoted,
      sourceNote,
      isSyntheticFallback,
      manifestHash,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur exécution Phase 0 Backtest" },
      { status: 500 }
    );
  }
}

export const POST = withPeaRoute(POSTHandler, true);
