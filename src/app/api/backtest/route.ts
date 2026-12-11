import { NextResponse } from "next/server";
import { getDb, withImmediateTransaction } from "@/lib/db/client";
import { loadAlignedBacktestBars } from "@/lib/data/market";
import { runPhase0Backtest } from "@/lib/strategy/backtest";
import { computeManifestSha256 } from "@/lib/strategy/v6-engine";

export async function POST() {
  try {
    const db = getDb();
    const { bars, sourceNote } = await loadAlignedBacktestBars(db);
    const report = runPhase0Backtest(bars);

    const manifestHash = computeManifestSha256({
      protocol: "V6.2",
      periodStart: report.periodStart,
      periodEnd: report.periodEnd,
      totalDays: report.totalDays,
      gatePassed: report.gatePassed,
      rv20Promoted: report.rv20Promoted,
    });

    const now = new Date().toISOString();
    withImmediateTransaction(db, () => {
      db.prepare(
        `INSERT INTO backtest_runs (manifest_hash, gate_passed, rv20_promoted, summary_json, curves_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(
        manifestHash,
        report.gatePassed ? 1 : 0,
        report.rv20Promoted ? 1 : 0,
        JSON.stringify({ ...report, sourceNote }),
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

      db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'phase0_gate_passed'").run(
        report.gatePassed ? "1" : "0",
        now
      );
      db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'rv20_promoted'").run(
        report.rv20Promoted ? "1" : "0",
        now
      );
      db.prepare("UPDATE protocol_config SET value = ?, updated_at = ? WHERE key = 'manifest_hash'").run(
        manifestHash,
        now
      );
    });

    return NextResponse.json({ ...report, sourceNote, manifestHash });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Erreur exécution Phase 0 Backtest" },
      { status: 500 }
    );
  }
}
